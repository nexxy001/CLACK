"use client";
import type RFB from "@novnc/novnc";
import { useEffect, useRef, useState } from "react";

const RETRY_MS = 2000;

/** The desktop's screen. The API drops input too unless a human is in control. */
export function LiveView({ connect, interactive }: { connect: () => Promise<string>; interactive: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB | undefined>(undefined);
  const allowed = useRef(interactive);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const retry = () => {
      if (!stopped) timer = setTimeout(() => void open(), RETRY_MS);
    };
    const open = async () => {
      try {
        // Loaded here because noVNC needs a browser.
        const [{ default: Client }, url] = await Promise.all([import("@novnc/novnc"), connect()]);
        if (stopped || !box.current) return;
        const client = new Client(box.current, url, { wsProtocols: ["binary"] });
        client.scaleViewport = true;
        client.background = "transparent";
        client.viewOnly = !allowed.current;
        client.addEventListener("connect", () => {
          setConnected(true);
          if (allowed.current) client.focus();
        });
        client.addEventListener("disconnect", () => {
          if (rfb.current === client) rfb.current = undefined;
          setConnected(false);
          retry();
        });
        rfb.current = client;
      } catch {
        retry(); // The desktop restarts during snapshots, so keep trying.
      }
    };
    void open();
    return () => {
      stopped = true;
      clearTimeout(timer);
      rfb.current?.disconnect();
      rfb.current = undefined;
    };
  }, [connect]);

  useEffect(() => {
    allowed.current = interactive;
    if (!rfb.current) return;
    rfb.current.viewOnly = !interactive;
    if (interactive) rfb.current.focus();
    else rfb.current.blur();
  }, [interactive]);

  return (
    <div
      className={`relative aspect-[1280/800] w-full overflow-hidden rounded-lg bg-panel ${interactive ? "ring-3 ring-human-button" : "ring-1 ring-ink/15"}`}
    >
      <div ref={box} className="absolute inset-0" />
      {!connected && (
        <p className="absolute inset-0 grid place-items-center text-sm text-muted">Connecting to the desktop…</p>
      )}
    </div>
  );
}
