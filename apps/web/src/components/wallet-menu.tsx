"use client";
import { useEffect, useRef, useState } from "react";
import { short } from "../lib/format.ts";
import { useSession } from "../lib/hooks.tsx";
import { saveSession } from "../lib/session.ts";
import { Icon } from "./icons.tsx";
import { SignInForm } from "./sign-in.tsx";
import { Button, cardClass } from "./ui.tsx";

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
        className="flex items-center gap-2 rounded-xl border border-tint-strong bg-tint px-3.5 py-2 text-sm font-medium text-accent transition-colors hover:bg-tint-strong"
      >
        <Icon name="wallet" />
        {wallet ? "Wallet" : "Connect wallet"}
        <Icon name="chevron" className="size-4" />
      </button>
      {open && (
        <div className={`${cardClass} absolute right-0 z-20 mt-2 w-[min(22rem,calc(100vw-2rem))] p-5 shadow-lg`}>
          {wallet ? (
            <div className="flex items-center justify-between gap-3">
              <div className="text-sm">
                <p className="font-medium">Connected</p>
                <p className="font-mono text-xs text-muted" title={wallet}>{short(wallet)}</p>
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
