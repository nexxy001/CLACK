import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { ByteReader, ViewerFilter, vncResponse } from "../src/vnc/rfb.ts";
import { onCleanup, setup } from "./harness.ts";

const key = (code: number, down: boolean) => Buffer.from([4, down ? 1 : 0, 0, 0, 0, 0, 0, code]);
const pointer = (buttons: number) => Buffer.from([5, buttons, 0, 10, 0, 20]);
const update = Buffer.from([3, 1, 0, 0, 0, 0, 5, 0, 3, 32]);
const clipboard = Buffer.from([6, 0, 0, 0, 0, 0, 0, 2, 104, 105]);
const resize = Buffer.concat([Buffer.from([251, 0, 5, 0, 3, 32, 1, 0]), Buffer.alloc(16)]);

describe("viewer filter", () => {
  it("passes only screen requests while the agent is in control", () => {
    const filter = new ViewerFilter(false);
    const sent = Buffer.concat([update, key(97, true), pointer(1), clipboard, resize, update]);
    expect(filter.push(sent)).toEqual(Buffer.concat([update, update]));
  });

  it("passes input for a human, whatever way the bytes are split", () => {
    const filter = new ViewerFilter(true);
    const sent = Buffer.concat([key(97, true), pointer(1), clipboard, update]);
    const received = [...sent].map((byte) => filter.push(Buffer.from([byte])));
    expect(Buffer.concat(received)).toEqual(sent);
    expect(filter.push(resize)).toHaveLength(0);
  });

  it("releases held keys and buttons on hand-back", () => {
    const filter = new ViewerFilter(true);
    filter.push(Buffer.concat([key(97, true), key(98, true), key(98, false), pointer(1)]));
    expect(filter.release()).toEqual(Buffer.concat([key(97, false), pointer(0)]));
    expect(filter.release()).toHaveLength(0);
  });

  it("rejects unknown messages, which could hide input", () => {
    expect(() => new ViewerFilter(false).push(Buffer.from([99]))).toThrow(/Unknown/);
  });

  it("answers a VNC password challenge like any VNC client", () => {
    // DES with a bit-reversed key: "\x80"-style check against a published vector,
    // DES(key=0101010101010101, 95F8A5E5DD31D900) = 8000000000000000.
    const password = Buffer.alloc(8, 0x80).toString("latin1");
    expect(vncResponse(password, Buffer.from("95F8A5E5DD31D900", "hex")).toString("hex")).toBe("8000000000000000");
  });
});

/** A minimal VNC server behind a WebSocket, like websockify and x11vnc. */
async function fakeDesktop(password: string) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  const input: Buffer[] = [];
  const challenge = Buffer.alloc(16, 7);
  server.on("connection", async (socket) => {
    const reader = new ByteReader();
    socket.on("message", (data) => reader.push(data as Buffer));
    socket.send("RFB 003.008\n");
    await reader.read(12);
    socket.send(Buffer.from([1, 2]));
    await reader.read(1);
    socket.send(challenge);
    const ok = (await reader.read(16)).equals(vncResponse(password, challenge));
    socket.send(Buffer.from([0, 0, 0, ok ? 0 : 1]));
    await reader.read(1);
    socket.send("SERVER-INIT");
    socket.removeAllListeners("message");
    if (reader.rest().length) throw new Error("unexpected input");
    socket.on("message", (data) => input.push(data as Buffer));
  });
  await new Promise((resolve) => server.once("listening", resolve));
  onCleanup(async () => {
    for (const client of server.clients) client.terminate();
    server.close();
  });
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, input };
}

describe("live view proxy", () => {
  it("streams the desktop and lets input through only during a takeover", async () => {
    const h = await setup();
    const owner = h.wallet();
    const id = await h.desktop(owner);
    const upstream = await fakeDesktop("secret12");
    h.driver.vnc = { url: upstream.url, password: "secret12" };
    await h.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = h.app.server.address() as AddressInfo;
    const { websocketUrl } = await h.services.desktops.liveView(id, owner.identity);
    const viewer = new WebSocket(websocketUrl.replace(/\/\/[^/]+/, `//127.0.0.1:${port}`), "binary");
    onCleanup(async () => viewer.terminate());
    const reader = new ByteReader();
    viewer.on("message", (data) => reader.push(data as Buffer));
    expect((await reader.read(12)).toString()).toBe("RFB 003.008\n");
    viewer.send("RFB 003.008\n");
    expect([...(await reader.read(2))]).toEqual([1, 1]);
    viewer.send(Buffer.from([1]));
    await reader.read(4);
    viewer.send(Buffer.from([1]));
    expect((await reader.read(11)).toString()).toBe("SERVER-INIT");

    const got = () => Buffer.concat(upstream.input);
    viewer.send(Buffer.concat([key(97, true), update]));
    await expect.poll(() => got().length).toBe(update.length);
    expect(got()).toEqual(update);

    await h.services.takeover.take(id, "human");
    viewer.send(key(98, true));
    await expect.poll(() => got().length).toBe(update.length + 8);
    await h.services.takeover.handBack(id, "human");
    viewer.send(Buffer.concat([key(99, true), update]));
    await expect.poll(() => got().length).toBe(update.length * 2 + 16);
    expect(got()).toEqual(Buffer.concat([update, key(98, true), key(98, false), update]));
  });

  it("refuses viewers without a valid ticket for that desktop", async () => {
    const h = await setup();
    const owner = h.wallet();
    const [id, other] = [await h.desktop(owner), await h.desktop(owner)];
    await h.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = h.app.server.address() as AddressInfo;
    const { token } = h.services.auth.liveViewToken(owner.address, other);
    const status = (query: string) =>
      new Promise((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/desktops/${id}/vnc${query}`);
        socket.on("unexpected-response", (_request, response) => resolve(response.statusCode));
        socket.on("open", () => resolve("open"));
        socket.on("error", () => {});
      });
    expect(await status("")).toBe(401);
    expect(await status("?ticket=nope")).toBe(401);
    expect(await status(`?ticket=${token}`)).toBe(403);
    expect(await status(`?ticket=${h.wallet().accessToken}`)).toBe(404);
  });
});
