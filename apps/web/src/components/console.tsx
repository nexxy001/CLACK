"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiFailure, call, type Desktop, type Pricing } from "../lib/api.ts";
import { dollars, remaining, short } from "../lib/format.ts";
import { useApiUrl, useNow, usePolling, useSession, useTask, useTicket } from "../lib/hooks.tsx";
import { fetchPricing, rentHour } from "../lib/rent.ts";
import { saveTicket, takeTicketFromUrl, type Session } from "../lib/session.ts";
import { statusTone } from "./desktop-list.tsx";
import { LiveView } from "./live-view.tsx";
import { SignIn } from "./sign-in.tsx";
import { Snapshots } from "./snapshots.tsx";
import { Button, Panel, Problem, Status } from "./ui.tsx";

export function Console({ id }: { id: string }) {
  const api = useApiUrl();
  const session = useSession();
  const ticket = useTicket(id);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const read = () => takeTicketFromUrl(id);
    read();
    setReady(true);
    // Opening a second link to the same desktop only changes the hash.
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, [id]);

  // A live-view link opens this one desktop. Everything else needs the owner.
  const token = ticket ?? session?.accessToken;
  const query = useMemo(
    () => (token ? async () => (await call<{ desktop: Desktop }>(api, `/v1/desktops/${id}`, { token })).desktop : undefined),
    [api, id, token],
  );
  const { data: desktop, error, refresh } = usePolling(query, 3000);
  const expired = error instanceof ApiFailure && error.status === 401;
  useEffect(() => {
    if (expired && ticket) saveTicket(id, undefined);
  }, [expired, ticket, id]);

  if (!ready || session === null) return null;
  if (!token || (expired && !ticket)) {
    return (
      <SignIn title="Open this desktop">
        <p>The link has expired or is incomplete. Ask your agent for a new one, or sign in as the owner.</p>
      </SignIn>
    );
  }
  if (!desktop) return error ? <Problem>{error.message}</Problem> : <p className="text-muted">Loading…</p>;
  const owner = session?.wallet === desktop.ownerWallet ? session : undefined;
  return <View desktop={desktop} token={token} viaTicket={!!ticket} owner={owner} stale={error} refresh={refresh} />;
}

function View(props: {
  desktop: Desktop;
  token: string;
  viaTicket: boolean;
  owner: Session | undefined;
  stale: Error | undefined;
  refresh: () => Promise<void>;
}) {
  const { desktop, token, viaTicket, owner, stale, refresh } = props;
  const { id } = desktop;
  const api = useApiUrl();
  const task = useTask();
  const human = desktop.control.mode === "HUMAN_CONTROL";
  const leaseLeft = remaining(desktop.leaseExpiresAt, useNow());
  const running = desktop.status === "running" && leaseLeft !== undefined;

  const connect = useCallback(async () => {
    if (viaTicket) return `${api.replace(/^http/, "ws")}/v1/desktops/${id}/vnc?ticket=${encodeURIComponent(token)}`;
    // A short-lived ticket, so that the login token never ends up in a URL.
    const { websocketUrl } = await call<{ websocketUrl: string }>(api, `/v1/desktops/${id}/live-view`, { method: "POST", token });
    return websocketUrl;
  }, [api, id, token, viaTicket]);

  const setControl = (mode: Desktop["control"]["mode"]) =>
    task.run(mode, async () => {
      await call(api, `/v1/desktops/${id}/takeover`, { method: "POST", token, body: { mode, by: "human" } });
      await refresh();
    });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <h1 className="font-mono text-lg font-semibold">
          <span className="sr-only">Desktop </span>
          {short(id)}
        </h1>
        <Status tone={statusTone(desktop.status)}>{desktop.status}</Status>
        <span aria-live="polite">
          <Status tone={human ? "human" : "good"}>{human ? "Human in control, agent paused" : "Agent in control"}</Status>
        </span>
        <div className="ml-auto">
          {human ? (
            <Button kind="human" className="px-4 py-2.5 text-base" disabled={!!task.busy} onClick={() => setControl("AGENT_CONTROL")}>
              {task.busy ? "Handing back…" : "Hand Control Back to Agent"}
            </Button>
          ) : (
            <Button kind="primary" className="px-4 py-2.5 text-base" disabled={!running || !!task.busy} onClick={() => setControl("HUMAN_CONTROL")}>
              {task.busy ? "Waiting for the agent…" : "Take Control (2FA / Login)"}
            </Button>
          )}
        </div>
      </div>
      <Problem>{task.error ?? stale?.message}</Problem>
      {human && desktop.control.reason && (
        <p className="rounded-md border border-human px-3 py-2 text-sm">
          The agent asks: <strong>{desktop.control.reason}</strong>
        </p>
      )}

      {running ? (
        <div>
          <LiveView connect={connect} interactive={human} />
          <p className="mt-2 text-sm text-muted">
            {human
              ? "Your mouse and keyboard now work in the desktop. Hand control back when you are done."
              : "You are watching. Take control to use the mouse and keyboard."}
          </p>
        </div>
      ) : (
        <div className="grid aspect-[1280/800] max-h-96 w-full place-items-center rounded-lg border border-line bg-panel p-6 text-center">
          <p className="max-w-md">
            {leaseLeft
              ? "The desktop is starting."
              : ["deleted", "failed"].includes(desktop.status)
                ? "This desktop no longer exists."
                : "The lease has ended. Files and logins are kept. Renew to continue where the agent left off."}
          </p>
        </div>
      )}

      <div className="grid items-start gap-6 lg:grid-cols-2">
        <Lease desktop={desktop} left={leaseLeft} owner={owner} refresh={refresh} />
        {owner ? (
          <Snapshots desktopId={id} token={owner.accessToken} running={running} humanControl={human} />
        ) : (
          <SignIn title="Owner access">
            <p>This link lets you watch and control the desktop. Renewing and snapshots need the owner&apos;s wallet.</p>
          </SignIn>
        )}
      </div>
    </div>
  );
}

function Lease(props: { desktop: Desktop; left: string | undefined; owner: Session | undefined; refresh: () => Promise<void> }) {
  const { desktop, left, owner, refresh } = props;
  const api = useApiUrl();
  const task = useTask();
  const pricing: Pricing | undefined = usePolling(useCallback(() => fetchPricing(api), [api]), 60_000).data;
  const gone = desktop.status === "deleted" || desktop.status === "failed";
  return (
    <Panel title="Lease">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <p>
            <span className="block text-4xl font-semibold tracking-tight tabular-nums">{left ?? "0:00:00"}</span>
            <span className="text-sm text-muted">{left ? "left" : "The lease has ended"}</span>
          </p>
          <Button
            kind="primary"
            disabled={!owner || !pricing || gone || !!task.busy}
            onClick={() =>
              owner && pricing && task.run("renew", async () => {
                await rentHour(api, owner, pricing, desktop.id);
                await refresh();
              })
            }
          >
            {task.busy ? "Renewing…" : "Renew 1 Hour"}
          </Button>
        </div>
        <Problem>{task.error}</Problem>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted">Price</dt>
          <dd>
            {!pricing
              ? "–"
              : pricing.paymentRequired
                ? `${dollars(pricing.hourlyUsd)} in USDC, less your $CLACK discount`
                : "Free on this test server"}
          </dd>
          <dt className="text-muted">Owner</dt>
          <dd className="font-mono">{short(desktop.ownerWallet)}</dd>
          <dt className="text-muted">ERC-8004 agent</dt>
          <dd className="font-mono">{desktop.erc8004AgentId ?? "None"}</dd>
        </dl>
        {!owner && <p className="text-sm text-muted">Sign in as the owner to renew.</p>}
      </div>
    </Panel>
  );
}
