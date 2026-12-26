"use client";
import { useEffect, useState } from "react";
import { useApiUrl, useTask } from "../lib/hooks.tsx";
import { saveSession, sessionFromToken } from "../lib/session.ts";
import { findWallets, signIn, type BrowserWallet } from "../lib/wallet.ts";
import { Button, Panel, Problem } from "./ui.tsx";

export function SignIn({ title = "Sign in", children }: { title?: string; children?: React.ReactNode }) {
  const api = useApiUrl();
  const [wallets, setWallets] = useState<BrowserWallet[]>();
  const [token, setToken] = useState("");
  const { busy, error, run } = useTask();
  useEffect(() => void findWallets().then(setWallets), []);
  return (
    <Panel title={title} className="max-w-xl">
      <div className="space-y-4 text-sm">
        {children}
        <p className="text-muted">Sign a message with the wallet that owns the desktops. It costs nothing.</p>
        <div className="flex flex-wrap gap-2">
          {wallets?.map((wallet) => (
            <Button key={wallet.id} kind="primary" disabled={!!busy} onClick={() => run(wallet.id, () => signIn(api, wallet))}>
              {busy === wallet.id ? "Check your wallet…" : `Sign in with ${wallet.name}`}
            </Button>
          ))}
          {wallets?.length === 0 && <p>No browser wallet found. Install one, or use an access token.</p>}
        </div>
        <details>
          <summary className="cursor-pointer text-muted">Use an access token</summary>
          <form
            className="mt-3 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void run("token", async () => saveSession(sessionFromToken(token)));
            }}
          >
            <input
              type="password"
              autoComplete="off"
              aria-label="Access token"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              className="min-w-0 flex-1 rounded-md border border-line bg-ground px-3 py-1.5 font-mono"
            />
            <Button type="submit" disabled={!token}>Sign in</Button>
          </form>
        </details>
        <Problem>{error}</Problem>
      </div>
    </Panel>
  );
}
