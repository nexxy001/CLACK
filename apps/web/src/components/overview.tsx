"use client";
import { useCallback, useState } from "react";
import { call, type AgentHeartbeat, type Receipts, type Stats } from "../lib/api.ts";
import { ago, dollars, networkName, short, tokens } from "../lib/format.ts";
import { useApiUrl, useNow, usePolling } from "../lib/hooks.tsx";
import { MyDesktops } from "./desktop-list.tsx";
import { RentButton } from "./rent-button.tsx";
import { RevenueChart } from "./revenue-chart.tsx";
import { Band, Button, Container, ExternalLink, Pill, Problem, Section, Waiting } from "./ui.tsx";

/** The most agents the API lists at once. */
const MAX_AGENTS = 50;
const FIRST_ROWS = 5;

export function Overview() {
  const api = useApiUrl();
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
    <>
      <Container className="py-14 sm:pt-20 sm:pb-16">
        <h1 className="max-w-4xl text-[clamp(2.75rem,7vw,5.25rem)] leading-[1.02] text-balance">
          Cloud desktops for your AI agents
        </h1>
        <p className="mt-6 mb-9 max-w-lg text-lg text-muted sm:text-xl">
          Give your agent its own computer. Files and logins are still there next time.
        </p>
        <RentButton />
      </Container>

      <Container className="pb-16 sm:pb-24">
        {stats.error && (
          <div className="mb-6">
            <Problem>{`${stats.error.message}${data ? " These numbers may be out of date." : ""}`}</Problem>
          </div>
        )}
        {/* Hairlines: between all four on a wide screen, and a cross in the two-by-two on a phone. */}
        <dl className="grid grid-cols-2 border-y border-line *:border-line *:py-6 *:odd:pr-4 *:even:border-l *:even:pl-5 max-lg:*:nth-[n+3]:border-t lg:grid-cols-4 lg:*:py-9 lg:*:pr-4 lg:*:not-first:border-l lg:*:not-first:pl-8">
          <Stat
            label="Active desktops"
            value={data && data.activeDesktops.toLocaleString("en-US")}
            note={data && `${data.totalBilledHours.toLocaleString("en-US")} ${data.totalBilledHours === 1 ? "paid hour" : "paid hours"} so far`}
          />
          <Stat
            label="Hourly revenue"
            value={data && dollars(data.revenue.hourly.at(-1)?.usd ?? 0)}
            note={data && `${dollars(data.revenue.usd)} all time`}
          />
          <Stat
            label="$CLACK burned"
            value={data && tokens(data.burn.totalBurned, 2)}
            note={data && `${data.burn.burnTransactions} ${data.burn.burnTransactions === 1 ? "burn" : "burns"} so far`}
          />
          <Stat
            label="Verified agents"
            value={agents && (agents.length === MAX_AGENTS ? `${MAX_AGENTS}+` : String(agents.length))}
            note={agents && `${agents.filter((agent) => agent.alive).length} online now`}
          />
        </dl>
      </Container>

      <Band>
        <Container className="py-12 sm:py-16">
          <MyDesktops heading={<h2 className="mb-6 text-2xl">Your desktops</h2>} />
        </Container>
      </Band>

      <Section title="Recent activity" note={data && `Every payment and burn on ${networkName(data.chainId)}.`}>
        <Problem>{receipts.error?.message}</Problem>
        {receipts.data ? <Activity receipts={receipts.data} now={now} /> : <Waiting failed={!!receipts.error} />}
      </Section>

      <Section rule title="Last 24 hours" note={data && revenueNote(data)}>
        <div className="grid gap-12 lg:grid-cols-2">
          <div>
            <h3 className="mb-2">Revenue by hour</h3>
            {data ? <RevenueChart hourly={data.revenue.hourly} /> : <Waiting failed={!!stats.error} />}
          </div>
          <div>
            <h3 className="mb-2">Agent uptime</h3>
            <Problem>{live.error?.message}</Problem>
            {agents ? <Agents agents={agents} now={now} api={api} /> : <Waiting failed={!!live.error} />}
          </div>
        </div>
      </Section>
    </>
  );
}

const revenueNote = ({ revenue, protocolMargin }: Stats) => {
  const other = Object.entries(revenue.byToken).filter(([symbol, amount]) => symbol !== "USDC" && Number(amount) > 0);
  const parts = [["USDC", revenue.byToken["USDC"] ?? "0"] as const, ...other];
  return `All time: ${parts.map(([symbol, amount]) => `${tokens(amount)} ${symbol}`).join(", ")}. ${protocolMargin.percent}% goes to $CLACK burns and liquidity.`;
};

function Stat({ label, value, note }: { label: string; value: string | undefined; note: string | undefined }) {
  const size = (value?.length ?? 0) > 8 ? "text-xl sm:text-3xl" : "text-4xl sm:text-[3.5rem]";
  return (
    <div className="flex min-w-0 flex-col">
      <dt className="text-sm font-medium sm:text-base">{label}</dt>
      <dd className={`mt-auto pt-5 leading-none font-semibold tracking-[-0.045em] wrap-anywhere ${size}`}>{value ?? "–"}</dd>
      <dd className="mt-3 min-h-5 text-sm text-muted">{note}</dd>
    </div>
  );
}

function Agents({ agents, now, api }: { agents: AgentHeartbeat[]; now: number; api: string }) {
  if (agents.length === 0) {
    return <p className="text-muted">0 agents checked in the last day. Agents with an ERC-8004 identity appear here once they rent.</p>;
  }
  return (
    <ul>
      {agents.map((agent) => (
        <li key={agent.erc8004AgentId} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line py-3 text-sm">
          <span className="min-w-24 font-semibold">Agent {short(agent.erc8004AgentId)}</span>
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
  if (rows.length === 0) return <p className="max-w-md text-2xl leading-snug font-semibold tracking-display text-balance">Nothing yet. The first rental shows up here the moment it settles.</p>;
  return (
    <>
      <ul className="divide-y divide-line border-y border-line">
        {(all ? rows : rows.slice(0, FIRST_ROWS)).map((row, i) => (
          <li key={`${row.txHash}-${row.what}-${i}`} className="flex items-center justify-between gap-4 py-4">
            <div>
              <p className="font-semibold">{row.what}</p>
              <p className="text-sm text-muted">{row.when}</p>
            </div>
            <div className="text-right text-sm whitespace-nowrap">
              <p className="min-h-5 font-semibold">{row.amount}</p>
              <ExternalLink href={row.explorerUrl} title={row.txHash}>View on Basescan</ExternalLink>
            </div>
          </li>
        ))}
      </ul>
      {rows.length > FIRST_ROWS && (
        <Button className="mt-6" onClick={() => setAll(!all)}>{all ? "Show less" : "Show more"}</Button>
      )}
    </>
  );
}
