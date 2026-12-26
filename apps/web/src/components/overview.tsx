"use client";
import Link from "next/link";
import { useCallback, useState } from "react";
import { call, type AgentHeartbeat, type Receipts, type Stats } from "../lib/api.ts";
import { ago, dollars, networkName, short, tokens } from "../lib/format.ts";
import { useApiUrl, useNow, usePolling, useSession } from "../lib/hooks.tsx";
import { DesktopCards } from "./desktop-list.tsx";
import { IconTile, type IconName } from "./icons.tsx";
import { RentButton } from "./rent-button.tsx";
import { RevenueChart } from "./revenue-chart.tsx";
import { Button, buttonClass, cardClass, ExternalLink, PageTitle, Panel, Pill, Problem, Waiting } from "./ui.tsx";

/** The most agents the API lists at once. */
const MAX_AGENTS = 50;
const FIRST_ROWS = 5;

export function Overview() {
  const api = useApiUrl();
  const session = useSession();
  const now = useNow(5000);
  const stats = usePolling(useCallback(() => call<Stats>(api, "/v1/stats"), [api]), 10_000);
  const live = usePolling(
    useCallback(() => call<{ agents: AgentHeartbeat[] }>(api, `/v1/liveness?limit=${MAX_AGENTS}`), [api]),
    10_000,
  );
  const receipts = usePolling(useCallback(() => call<Receipts>(api, "/v1/receipts?limit=15"), [api]), 15_000);
  const { data } = stats;
  const agents = live.data?.agents;
  return (
    <div className="space-y-6 sm:space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-5">
        <PageTitle title="Cloud desktops for your AI agents">
          Give your agent its own computer. Files and logins are still there next time.
        </PageTitle>
        <RentButton />
      </div>
      <Problem>{stats.error && `${stats.error.message}${data ? " These numbers may be out of date." : ""}`}</Problem>

      <dl className="grid grid-cols-2 gap-3 sm:gap-5 lg:grid-cols-4">
        <Stat
          icon="desktop"
          label="Active desktops"
          value={data && data.activeDesktops.toLocaleString("en-US")}
          note={data && `${data.totalBilledHours.toLocaleString("en-US")} ${data.totalBilledHours === 1 ? "paid hour" : "paid hours"} so far`}
        />
        <Stat
          icon="money"
          label="Hourly revenue"
          value={data && dollars(data.revenue.hourly.at(-1)?.usd ?? 0)}
          note={data && `${dollars(data.revenue.usd)} all time`}
        />
        <Stat
          icon="flame"
          label="$CLACK burned"
          value={data && tokens(data.burn.totalBurned, 2)}
          note={data && `${data.burn.burnTransactions} ${data.burn.burnTransactions === 1 ? "burn" : "burns"} so far`}
        />
        <Stat
          icon="verified"
          label="Verified agents"
          value={agents && (agents.length === MAX_AGENTS ? `${MAX_AGENTS}+` : String(agents.length))}
          note={agents && `${agents.filter((agent) => agent.alive).length} online now`}
        />
      </dl>

      <Panel title="Your desktops">
        {session ? (
          <DesktopCards session={session} />
        ) : (
          session === undefined && (
            <div className="flex flex-wrap items-center justify-between gap-4">
              <p className="text-muted">Connect your wallet to see your desktops here.</p>
              <Link href="/desktops" className={buttonClass()}>Connect wallet</Link>
            </div>
          )
        )}
      </Panel>

      <Panel title="Recent activity" aside={data && `On ${networkName(data.chainId)}`}>
        <Problem>{receipts.error?.message}</Problem>
        {receipts.data ? <Activity receipts={receipts.data} now={now} /> : <Waiting failed={!!receipts.error} />}
      </Panel>

      <details className={cardClass}>
        <summary className="rounded-2xl px-5 py-4 font-medium text-muted transition-colors hover:text-ink sm:px-7">More numbers</summary>
        <div className="grid gap-10 px-5 pt-3 pb-7 sm:px-7 lg:grid-cols-2">
          <div>
            <h3 className="mb-2 font-medium">Revenue, last 24 hours</h3>
            {data ? <RevenueChart hourly={data.revenue.hourly} /> : <Waiting failed={!!stats.error} />}
            {data && <p className="mt-4 text-sm text-muted">{revenueNote(data)}</p>}
          </div>
          <div>
            <h3 className="mb-2 font-medium">Agent uptime, last 24 hours</h3>
            <Problem>{live.error?.message}</Problem>
            {agents ? <Agents agents={agents} now={now} api={api} /> : <Waiting failed={!!live.error} />}
          </div>
        </div>
      </details>
    </div>
  );
}

const revenueNote = ({ revenue, protocolMargin }: Stats) => {
  const other = Object.entries(revenue.byToken).filter(([symbol, amount]) => symbol !== "USDC" && Number(amount) > 0);
  const parts = [["USDC", revenue.byToken["USDC"] ?? "0"] as const, ...other];
  return `All time: ${parts.map(([symbol, amount]) => `${tokens(amount)} ${symbol}`).join(", ")}. ${protocolMargin.percent}% goes to $CLACK burns and liquidity.`;
};

function Stat({ icon, label, value, note }: { icon: IconName; label: string; value: string | undefined; note: string | undefined }) {
  return (
    <div className={`${cardClass} p-4 sm:p-6`}>
      <IconTile name={icon} />
      <dt className="mt-4 text-sm text-muted sm:text-base">{label}</dt>
      <dd className="mt-1 text-2xl font-semibold tracking-tight wrap-anywhere sm:text-4xl">{value ?? "–"}</dd>
      <dd className="mt-1 min-h-5 text-xs text-muted sm:text-sm">{note}</dd>
    </div>
  );
}

function Agents({ agents, now, api }: { agents: AgentHeartbeat[]; now: number; api: string }) {
  if (agents.length === 0) {
    return <p className="text-sm text-muted">0 agents checked in the last day. Agents with an ERC-8004 identity appear here once they rent.</p>;
  }
  return (
    <ul className="divide-y divide-line">
      {agents.map((agent) => (
        <li key={agent.erc8004AgentId} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-sm">
          <span className="min-w-24 font-medium">Agent {short(agent.erc8004AgentId)}</span>
          <Pill tone={agent.alive ? "good" : "bad"}>{agent.alive ? "Online" : "Offline"}</Pill>
          <span className="text-muted tabular-nums">{(agent.uptime24h.ratio * 100).toFixed(1)}% uptime</span>
          <span className="ml-auto">
            <ExternalLink href={`${api}/v1/liveness/${agent.erc8004AgentId}`} title="Signed proof of this check">
              Checked {ago(agent.checkedAt, now)}
            </ExternalLink>
          </span>
        </li>
      ))}
    </ul>
  );
}

const recordLabels = { binding: "Desktop registered", receipt: "Rental recorded", heartbeat: "Agent check-in recorded" };

function Activity({ receipts, now }: { receipts: Receipts; now: number }) {
  const [all, setAll] = useState(false);
  const timed = [
    ...receipts.rentals.map((r) => ({
      ...r, what: r.kind === "create" ? "Desktop rented" : "Time added", amount: `${tokens(r.amount)} ${r.token}`, at: r.settledAt,
    })),
    ...receipts.marginForwards.map((r) => ({
      ...r, what: "Set aside for $CLACK burns", amount: `${tokens(r.amount)} ${r.token}`, at: r.confirmedAt,
    })),
    ...receipts.registryRecords.map((r) => ({ ...r, what: recordLabels[r.kind], amount: "", at: r.recordedAt })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const rows = [
    ...receipts.burns.map((r) => ({
      what: "$CLACK burned", amount: tokens(r.amount), when: `Block ${r.blockNumber}`, txHash: r.txHash, explorerUrl: r.explorerUrl,
    })),
    ...timed.map(({ what, amount, at, txHash, explorerUrl }) => ({ what, amount, when: ago(at, now), txHash, explorerUrl })),
  ];
  if (rows.length === 0) return <p className="text-sm text-muted">Nothing here yet. Rentals and burns show up as they happen.</p>;
  return (
    <>
      <ul className="divide-y divide-line">
        {(all ? rows : rows.slice(0, FIRST_ROWS)).map((row, i) => (
          <li key={`${row.txHash}-${row.what}-${i}`} className="flex items-center justify-between gap-4 py-3 text-sm">
            <div>
              <p className="font-medium">{row.what}</p>
              <p className="text-muted">{row.when}</p>
            </div>
            <div className="text-right">
              <p className="min-h-5 tabular-nums">{row.amount}</p>
              <ExternalLink href={row.explorerUrl} title={row.txHash}>View on Basescan</ExternalLink>
            </div>
          </li>
        ))}
      </ul>
      {rows.length > FIRST_ROWS && (
        <Button kind="quiet" className="mt-2 -ml-4" onClick={() => setAll(!all)}>{all ? "Show less" : "Show more"}</Button>
      )}
    </>
  );
}
