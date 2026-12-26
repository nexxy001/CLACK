"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useMemo } from "react";
import { call, type Desktop } from "../lib/api.ts";
import { dollars, remaining } from "../lib/format.ts";
import { useApiUrl, useNow, usePolling, useSession, useTask } from "../lib/hooks.tsx";
import { fetchPricing, rentHour } from "../lib/rent.ts";
import type { Session } from "../lib/session.ts";
import { SignIn } from "./sign-in.tsx";
import { Button, Panel, Problem, Status } from "./ui.tsx";

export function DesktopList() {
  const session = useSession();
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Your desktops</h1>
      {session ? <Owned session={session} /> : session === undefined && <SignIn />}
    </div>
  );
}

export const statusTone = (status: Desktop["status"]) =>
  status === "running" ? "good" : status === "failed" || status === "deleted" ? "bad" : "muted";

function Owned({ session }: { session: Session }) {
  const api = useApiUrl();
  const router = useRouter();
  const now = useNow();
  const list = useMemo(
    () => () => call<{ desktops: Desktop[] }>(api, "/v1/desktops", { token: session.accessToken }),
    [api, session.accessToken],
  );
  const { data, error } = usePolling(list, 5000);
  const pricing = usePolling(useCallback(() => fetchPricing(api), [api]), 60_000).data;
  const task = useTask();
  return (
    <Panel
      title={data ? `${data.desktops.length} ${data.desktops.length === 1 ? "desktop" : "desktops"}` : "Loading…"}
      aside={
        <Button
          kind="primary"
          disabled={!pricing || !!task.busy}
          onClick={() =>
            pricing &&
            task.run("rent", async () => {
              const desktop = await rentHour(api, session, pricing);
              router.push(`/desktops/${desktop.id}`);
            })
          }
        >
          {task.busy ? "Starting…" : `Rent 1 hour${pricing?.paymentRequired ? ` · ${dollars(pricing.hourlyUsd)}` : ""}`}
        </Button>
      }
    >
      <Problem>{task.error ?? error?.message}</Problem>
      {data?.desktops.length === 0 && <p className="text-sm text-muted">Rent one here, or let your agent do it over MCP.</p>}
      <ul className="divide-y divide-line">
        {data?.desktops.map((desktop) => (
          <li key={desktop.id}>
            <Link
              href={`/desktops/${desktop.id}`}
              className="flex flex-wrap items-center gap-x-6 gap-y-1 py-3 text-sm hover:text-accent"
            >
              <span className="font-mono">{desktop.id}</span>
              <Status tone={statusTone(desktop.status)}>{desktop.status}</Status>
              {desktop.control.mode === "HUMAN_CONTROL" && <Status tone="human">Human in control</Status>}
              <span className="ml-auto text-muted tabular-nums">
                {remaining(desktop.leaseExpiresAt, now)?.concat(" left") ?? "Lease ended"}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
