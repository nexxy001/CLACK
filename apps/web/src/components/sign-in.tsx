"use client";
import { useEffect, useState } from "react";
import { useApiUrl, useTask } from "../lib/hooks.tsx";
import { saveSession, sessionFromToken } from "../lib/session.ts";
import { findWallets, signIn, type BrowserWallet } from "../lib/wallet.ts";
import { Block, Button, Problem } from "./ui.tsx";

export function SignInForm() {
  const api = useApiUrl();
  const [wallets, setWallets] = useState<BrowserWallet[]>();
  const [token, setToken] = useState("");
  const { busy, error, run } = useTask();
  useEffect(() => void findWallets().then(setWallets), []);
  return (
    <div className="space-y-5 text-sm">
      <p className="text-base text-muted">Connecting is free. Your wallet will ask you to sign a short message.</p>
      <div className="flex flex-wrap gap-2">
        {wallets?.map((wallet) => (
          <Button
            key={wallet.id}
            kind={wallets.length === 1 ? "ink" : "plain"}
            disabled={!!busy}
            onClick={() => run(wallet.id, () => signIn(api, wallet))}
          >
            {busy === wallet.id ? "Check your wallet…" : `Connect ${wallet.name}`}
          </Button>
        ))}
        {wallets?.length === 0 && <p>We couldn&apos;t find a wallet in this browser. Install one and reload the page.</p>}
      </div>
      <details>
        <summary className="text-muted hover:text-ink">Use an access token instead</summary>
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
            className="min-w-0 flex-1 h-11 rounded-lg border border-line bg-panel px-3"
          />
          <Button type="submit" disabled={!token}>Sign in</Button>
        </form>
      </details>
      <Problem>{error}</Problem>
    </div>
  );
}

export const SignIn = ({ title, children }: { title: string; children?: React.ReactNode }) => (
  <Block title={title}>
    <div className="max-w-md space-y-3">
      {children}
      <SignInForm />
    </div>
  </Block>
);
