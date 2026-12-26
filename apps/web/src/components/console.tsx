"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiFailure, call, type Desktop, type Pricing } from "../lib/api.ts";
import { desktopName, dollars, remaining, short } from "../lib/format.ts";
import { useApiUrl, useNow, usePolling, useSession, useTask, useTicket } from "../lib/hooks.tsx";
import { fetchPricing, rentHour } from "../lib/rent.ts";
import { saveTicket, takeTicketFromUrl, type Session } from "../lib/session.ts";
import { describe } from "./desktop-list.tsx";
import { LiveView } from "./live-view.tsx";
import { SignIn } from "./sign-in.tsx";
import { Snapshots } from "./snapshots.tsx";
import { Button, cardClass, Panel, Pill, Problem } from "./ui.tsx";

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
      <SignIn title="This link has expired">
        <p>Ask your agent for a new link, or connect the wallet that owns this desktop.</p>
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

  const { tone, label } = describe(desktop, leaseLeft);
  return (
    <div className="space-y-5">
      <div className={`${cardClass} p-4 sm:p-6`}>
        {/* As large as fits, so that the screen and its buttons are visible together. */}
        <div className="mx-auto space-y-4 md:max-w-[max(36rem,calc((100dvh-20rem)*1.6))]">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <h1 className="text-xl font-semibold sm:text-2xl" title={id}>{desktopName(id)}</h1>
            <span aria-live="polite">
              <Pill tone={tone}>{label}</Pill>
            </span>
            <div className="ml-auto max-sm:w-full">
              {human ? (
                <Button kind="human" size="large" className="max-sm:w-full" disabled={!!task.busy} onClick={() => setControl("AGENT_CONTROL")}>
                  {task.busy ? "Handing back…" : "Hand Back to Agent"}
                </Button>
              ) : (
                <Button kind="primary" size="large" className="max-sm:w-full" disabled={!running || !!task.busy} onClick={() => setControl("HUMAN_CONTROL")}>
                  {task.busy ? "Waiting for your agent…" : "Take Control"}
                </Button>
              )}
            </div>
          </div>
          <Problem>{task.error ?? stale?.message}</Problem>
          {human && desktop.control.reason && (
            <p className="rounded-xl bg-human-tint px-4 py-3 text-sm text-human">
              Your agent asks: <strong>{desktop.control.reason}</strong>
            </p>
          )}
          {running ? (
            <>
              <LiveView connect={connect} interactive={human} />
              <p className="text-center text-sm text-muted">
                {human
                  ? "Your mouse and keyboard work in the desktop. Your agent waits until you hand it back."
                  : "You're watching live. Take control to sign in somewhere or enter a 2FA code."}
              </p>
            </>
          ) : (
            <div className="grid aspect-[1280/800] max-h-80 w-full place-items-center rounded-xl bg-tint p-6 text-center">
              <p className="max-w-md">
                {["deleted", "failed"].includes(desktop.status)
                  ? "This desktop is no longer available."
                  : leaseLeft
                    ? "Your desktop is starting. This takes a few seconds."
                    : "Time is up, but your files and logins are kept. Add an hour to pick up where you left off."}
              </p>
            </div>
          )}
        </div>
      </div>

      <div className="grid items-start gap-5 lg:grid-cols-2">
        <Lease desktop={desktop} left={leaseLeft} owner={owner} refresh={refresh} />
        {owner ? (
          <Snapshots desktopId={id} token={owner.accessToken} running={running} humanControl={human} />
        ) : (
          <SignIn title="Is this your desktop?">
            <p>Connect the wallet that rented it to add time or save snapshots.</p>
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
  const ends = desktop.leaseExpiresAt && new Date(desktop.leaseExpiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <Panel title="Lease" icon="clock">
      <div className="space-y-5">
        <div>
          <p className="text-3xl font-semibold tracking-tight tabular-nums">{left ? `${left} left` : "No time left"}</p>
          <p className="mt-1 text-sm text-muted">{left ? `Your desktop is active until ${ends}.` : gone ? "This desktop is no longer available." : "Your files and logins are kept."}</p>
        </div>
        <Button
          disabled={!owner || !pricing || gone || !!task.busy}
          onClick={() =>
            owner && pricing && task.run("renew", async () => {
              await rentHour(api, owner, pricing, desktop.id);
              await refresh();
            })
          }
        >
          {task.busy ? "Adding time…" : `Add 1 hour${pricing ? ` (${pricing.paymentRequired ? dollars(pricing.hourlyUsd) : "free"})` : ""}`}
        </Button>
        <Problem>{task.error}</Problem>
        <p className="text-xs text-muted">
          {pricing?.paymentRequired && "Paid in USDC. $CLACK holders pay less. "}
          Owner <span className="font-mono" title={desktop.ownerWallet}>{short(desktop.ownerWallet)}</span>
          {desktop.erc8004AgentId && `, verified agent ${short(desktop.erc8004AgentId)}`}
        </p>
      </div>
    </Panel>
  );
}
