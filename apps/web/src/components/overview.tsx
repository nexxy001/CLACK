"use client";
import { useCallback } from "react";
import { call, type AgentHeartbeat, type Receipts, type Stats } from "../lib/api.ts";
import { ago, dollars, networkName, short, tokens } from "../lib/format.ts";
import { useApiUrl, useNow, usePolling } from "../lib/hooks.tsx";
import { RevenueChart } from "./revenue-chart.tsx";
import { ExternalLink, Panel, Problem, Status } from "./ui.tsx";

export function Overview() {
  const api = useApiUrl();
  const stats = usePolling(useCallback(() => call<Stats>(api, "/v1/stats"), [api]), 10_000);
  const live = usePolling(useCallback(() => call<{ agents: AgentHeartbeat[] }>(api, "/v1/liveness"), [api]), 10_000);
  const receipts = usePolling(useCallback(() => call<Receipts>(api, "/v1/receipts?limit=15"), [api]), 15_000);
  const { data } = stats;
  const now = useNow(5000);
  return (
    <div className="space-y-6">
      <div className="max-w-2xl">
        <h1 className="text-3xl font-semibold tracking-tight text-balance">Persistent cloud desktops for AI agents</h1>
        <p className="mt-2 text-muted">
          Agents rent a Linux desktop by the hour with x402 on Base. Files and browser logins stay between sessions.
          {data && ` Live on ${networkName(data.chainId)}.`}
        </p>
      </div>
      <Problem>{stats.error && `${stats.error.message}. ${data ? "These numbers may be out of date." : ""}`}</Problem>

      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-line bg-line lg:grid-cols-4">
        <Tile label="Active desktops" value={data && String(data.activeDesktops)} note={data && `${data.totalBilledHours} hours billed in total`} />
        <Tile
          label="Revenue this hour"
          value={data && dollars(data.revenue.hourly.at(-1)?.usd ?? 0)}
          note="Payments confirmed on Base"
        />
        <Tile label="Revenue in total" value={data && dollars(data.revenue.usd)} note={data && revenueNote(data)} />
        <Tile
          label="$CLACK burned"
          value={data && tokens(data.burn.totalBurned, 2)}
          note={data && `${data.burn.burnTransactions} burn ${data.burn.burnTransactions === 1 ? "transaction" : "transactions"}`}
        />
      </dl>

      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title="x402 revenue per hour" aside="Last 24 hours">
          {data ? <RevenueChart hourly={data.revenue.hourly} /> : <Waiting failed={!!stats.error} />}
        </Panel>
        <Panel title="ERC-8004 agent uptime" aside="Checked every minute">
          <Problem>{live.error?.message}</Problem>
          {!live.data ? (
            <Waiting failed={!!live.error} />
          ) : live.data.agents.length === 0 ? (
            <p className="text-sm text-muted">0 agents checked in the last day. Desktops rented with an ERC-8004 agent id appear here.</p>
          ) : (
            <ul className="divide-y divide-line">
              {live.data.agents.map((agent) => (
                <li key={agent.erc8004AgentId} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2.5 text-sm">
                  <span className="min-w-28 font-mono">Agent {short(agent.erc8004AgentId)}</span>
                  <Status tone={agent.alive ? "good" : "bad"}>{agent.alive ? "Alive" : "Down"}</Status>
                  <span className="text-muted tabular-nums">
                    {(agent.uptime24h.ratio * 100).toFixed(1)}% of {agent.uptime24h.checks} checks
                  </span>
                  <a
                    className="ml-auto text-accent underline-offset-2 hover:underline"
                    href={`${api}/v1/liveness/${agent.erc8004AgentId}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {ago(agent.checkedAt, now)}, signed receipt
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <Panel
        title="Transactions on Base"
        aside={data?.registry && `In DesktopBillingRegistry: desktops ${data.registry.bindings}, receipts ${data.registry.receipts}`}
      >
        <Problem>{receipts.error?.message}</Problem>
        {receipts.data ? <Transactions receipts={receipts.data} now={now} /> : <Waiting failed={!!receipts.error} />}
      </Panel>
    </div>
  );
}

const revenueNote = ({ revenue, protocolMargin }: Stats) => {
  const other = Object.entries(revenue.byToken).filter(([symbol, amount]) => symbol !== "USDC" && Number(amount) > 0);
  const parts = [["USDC", revenue.byToken["USDC"] ?? "0"] as const, ...other];
  return `${parts.map(([symbol, amount]) => `${tokens(amount)} ${symbol}`).join(", ")}. ${protocolMargin.percent}% goes to burns and liquidity`;
};

function Tile({ label, value, note }: { label: string; value: string | undefined; note?: string | undefined }) {
  return (
    <div className="bg-panel p-5">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="mt-1 text-3xl font-semibold tracking-tight">{value ?? "–"}</dd>
      <dd className="mt-1 text-xs text-muted">{note}</dd>
    </div>
  );
}

const Waiting = ({ failed }: { failed: boolean }) => (
  <p className="text-sm text-muted">{failed ? "Not available right now." : "Loading…"}</p>
);

const registryLabels = { binding: "Desktop bound", receipt: "Receipt recorded", heartbeat: "Heartbeat checkpoint" };

function Transactions({ receipts, now }: { receipts: Receipts; now: number }) {
  const timed = [
    ...receipts.rentals.map((r) => ({
      ...r, what: r.kind === "create" ? "Desktop rented" : "Lease renewed", amount: `${tokens(r.amount)} ${r.token}`, at: r.settledAt,
    })),
    ...receipts.marginForwards.map((r) => ({
      ...r, what: "Margin to burn router", amount: `${tokens(r.amount)} ${r.token}`, at: r.confirmedAt,
    })),
    ...receipts.registryRecords.map((r) => ({ ...r, what: registryLabels[r.kind], amount: "", at: r.recordedAt })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const rows = [
    ...receipts.burns.map((r) => ({
      what: "$CLACK burned", amount: tokens(r.amount), when: `Block ${r.blockNumber}`, txHash: r.txHash, explorerUrl: r.explorerUrl,
    })),
    ...timed.map(({ what, amount, at, txHash, explorerUrl }) => ({ what, amount, when: ago(at, now), txHash, explorerUrl })),
  ];
  if (rows.length === 0) return <p className="text-sm text-muted">0 transactions so far.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-muted">
            <th className="pb-2 font-normal">Type</th>
            <th className="pb-2 font-normal">Amount</th>
            <th className="pb-2 font-normal">When</th>
            <th className="pb-2 font-normal">Basescan</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={`${row.txHash}-${row.what}-${i}`} className="border-t border-line">
              <td className="py-2 pr-4 whitespace-nowrap">{row.what}</td>
              <td className="py-2 pr-4 whitespace-nowrap tabular-nums">{row.amount}</td>
              <td className="py-2 pr-4 whitespace-nowrap text-muted">{row.when}</td>
              <td className="py-2 font-mono">
                <ExternalLink href={row.explorerUrl}>{short(row.txHash)}</ExternalLink>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
