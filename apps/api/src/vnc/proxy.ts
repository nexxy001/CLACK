import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import type { AuthService } from "../auth.ts";
import type { DesktopService } from "../desktops.ts";
import { toApiError } from "../errors.ts";
import type { TakeoverService } from "../takeover.ts";
import { ByteReader, clientHandshake, serverHandshake, ViewerFilter } from "./rfb.ts";

const PATH = /^\/v1\/desktops\/([a-z0-9-]{3,48})\/vnc$/;
const HANDSHAKE_MS = 10_000;
const PING_MS = 30_000;
const MAX_VIEWERS = 5;
/** Stop reading from the desktop while a slow viewer has this much queued. */
const MAX_QUEUED = 4 * 1024 * 1024;

/**
 * Live view for noVNC. It logs in to the desktop's VNC server itself, so the
 * browser never sees that password, and drops the viewer's input unless a human
 * has taken control.
 */
export function attachVncProxy(
  server: Server,
  services: { auth: AuthService; desktops: DesktopService; takeover: TakeoverService },
) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * 1024 * 1024,
    perMessageDeflate: false,
    handleProtocols: (offered) => (offered.has("binary") ? "binary" : false),
  });
  const viewers = new Map<string, number>();

  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    void accept(request, socket, head).catch((error: unknown) => {
      const { status, code } = toApiError(error);
      socket.end(`HTTP/1.1 ${status} ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
  });

  async function accept(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(request.url ?? "/", "http://localhost");
    const desktopId = PATH.exec(url.pathname)?.[1];
    if (!desktopId) {
      socket.end("HTTP/1.1 404 not_found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    // Browsers cannot set headers on a WebSocket, hence the short-lived ticket.
    const ticket = url.searchParams.get("ticket");
    const identity = services.auth.identify(ticket ? `Bearer ${ticket}` : request.headers.authorization);
    const upstream = await services.desktops.vnc(desktopId, identity);
    if ((viewers.get(desktopId) ?? 0) >= MAX_VIEWERS) {
      socket.end("HTTP/1.1 429 too_many_viewers\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (viewer) => {
      viewers.set(desktopId, (viewers.get(desktopId) ?? 0) + 1);
      viewer.once("close", () => {
        const left = (viewers.get(desktopId) ?? 1) - 1;
        if (left > 0) viewers.set(desktopId, left);
        else viewers.delete(desktopId);
      });
      void bridge(viewer, desktopId, upstream).catch(() => viewer.close(1011, "live view failed"));
    });
  }

  async function bridge(viewer: WebSocket, desktopId: string, target: { url: string; password: string }) {
    const desktop = new WebSocket(target.url, "binary", { perMessageDeflate: false });
    const fromViewer = new ByteReader();
    const fromDesktop = new ByteReader();
    const toViewer = (data: Buffer) => {
      if (viewer.readyState === WebSocket.OPEN) viewer.send(data);
    };
    const toDesktop = (data: Buffer) => {
      if (data.length > 0 && desktop.readyState === WebSocket.OPEN) desktop.send(data);
    };
    const onViewer = (data: WebSocket.RawData) => fromViewer.push(data as Buffer);
    const onDesktop = (data: WebSocket.RawData) => fromDesktop.push(data as Buffer);
    viewer.on("message", onViewer);
    desktop.on("message", onDesktop);

    let unsubscribe = () => {};
    let ping: NodeJS.Timeout | undefined;
    const end = () => {
      clearInterval(ping);
      unsubscribe();
      fromViewer.fail(new Error("closed"));
      fromDesktop.fail(new Error("closed"));
      viewer.close();
      desktop.close();
    };
    for (const socket of [viewer, desktop]) {
      socket.on("close", end);
      socket.on("error", end);
    }

    const timer = setTimeout(end, HANDSHAKE_MS);
    try {
      await serverHandshake(fromDesktop, toDesktop, target.password);
      await clientHandshake(fromViewer, toViewer);
    } finally {
      clearTimeout(timer);
    }
    toDesktop(Buffer.from([1])); // Share the desktop with other viewers.

    // Subscribe before reading the mode, so that no change is missed.
    const filter = new ViewerFilter(false);
    let changed = false;
    unsubscribe = services.takeover.subscribe(desktopId, (mode) => {
      changed = true;
      filter.inputAllowed = mode === "HUMAN_CONTROL";
      if (!filter.inputAllowed) toDesktop(filter.release());
    });
    const { mode } = await services.takeover.state(desktopId);
    if (!changed) filter.inputAllowed = mode === "HUMAN_CONTROL";

    const relay = (data: Buffer) => {
      try {
        toDesktop(filter.push(data));
      } catch {
        viewer.close(1002, "protocol error");
      }
    };
    viewer.off("message", onViewer);
    desktop.off("message", onDesktop);
    viewer.on("message", (data: WebSocket.RawData) => relay(data as Buffer));
    desktop.on("message", (data: WebSocket.RawData) => {
      if (viewer.readyState !== WebSocket.OPEN) return;
      viewer.send(data as Buffer, () => {
        if (desktop.isPaused && viewer.bufferedAmount < MAX_QUEUED) desktop.resume();
      });
      if (viewer.bufferedAmount >= MAX_QUEUED) desktop.pause();
    });
    toViewer(fromDesktop.rest());
    relay(fromViewer.rest());

    // Closing the tab while holding a key must not leave it pressed either.
    viewer.once("close", () => toDesktop(filter.release()));
    let answered = true;
    viewer.on("pong", () => (answered = true));
    ping = setInterval(() => {
      if (!answered) return void viewer.terminate();
      answered = false;
      viewer.ping();
    }, PING_MS);
  }

  return {
    close() {
      for (const viewer of wss.clients) viewer.terminate();
      wss.close();
    },
  };
}
