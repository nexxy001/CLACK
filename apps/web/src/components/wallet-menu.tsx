"use client";
import { useEffect, useRef, useState } from "react";
import { short } from "../lib/format.ts";
import { useSession } from "../lib/hooks.tsx";
import { saveSession } from "../lib/session.ts";
import { SignInForm } from "./sign-in.tsx";
import { Button } from "./ui.tsx";

export function WalletMenu() {
  const session = useSession();
  const wallet = session?.wallet;
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => setOpen(false), [wallet]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return (
    <div ref={box} className="relative">
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-10 items-center gap-2 rounded-lg border border-line px-4 text-sm font-semibold transition-colors hover:border-ink"
      >
        {wallet ? "Wallet" : "Connect wallet"}
        <svg aria-hidden viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="1.6" className="w-2.5"><path d="m1 1 4 4 4-4" /></svg>
      </button>
      {open && (
        <div className={"absolute right-0 z-20 mt-2 w-[min(22rem,calc(100vw-2.5rem))] rounded-lg border border-line bg-panel p-5 shadow-[0_16px_40px_-12px_rgb(11_15_25/0.2)]"}>
          {wallet ? (
            <div className="flex items-center justify-between gap-3">
              <div className="text-sm">
                <p className="font-semibold">Connected</p>
                <p className="text-muted" title={wallet}>{short(wallet)}</p>
              </div>
              <Button onClick={() => saveSession(undefined)}>Sign out</Button>
            </div>
          ) : (
            <SignInForm />
          )}
        </div>
      )}
    </div>
  );
}
