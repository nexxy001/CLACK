"use client";
import { useState } from "react";
import type { Stats } from "../lib/api.ts";
import { dollars } from "../lib/format.ts";

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Confirmed revenue per hour. One series, so the title names it. */
export function RevenueChart({ hourly }: { hourly: Stats["revenue"]["hourly"] }) {
  const [active, setActive] = useState<number>();
  const values = hourly.map((row) => Number(row.usd));
  const max = Math.max(...values);
  const shown = active === undefined ? undefined : hourly[active];
  return (
    <div>
      <p className="h-6 text-sm text-muted" aria-live="polite">
        {shown
          ? `${time(shown.hour)}: ${dollars(shown.usd)} from ${shown.payments} ${shown.payments === 1 ? "payment" : "payments"}`
          : max === 0
            ? "No confirmed payments in the last 24 hours"
            : `Busiest hour ${dollars(max)}`}
      </p>
      <div className="flex h-36 items-stretch border-b border-line" onMouseLeave={() => setActive(undefined)}>
        {hourly.map((row, i) => (
          <button
            key={row.hour}
            type="button"
            aria-label={`${time(row.hour)}, ${dollars(row.usd)}, ${row.payments} payments`}
            onMouseEnter={() => setActive(i)}
            onFocus={() => setActive(i)}
            onBlur={() => setActive(undefined)}
            className={`flex flex-1 cursor-default items-end px-px ${active === i ? "bg-ground" : ""}`}
          >
            {(values[i] ?? 0) > 0 && (
              <span
                className="mx-auto w-full max-w-6 rounded-t bg-series"
                style={{ height: `max(2px, ${((values[i] ?? 0) / max) * 100}%)` }}
              />
            )}
          </button>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-xs text-muted tabular-nums">
        <span>{hourly[0] && time(hourly[0].hour)}</span>
        <span>{hourly[12] && time(hourly[12].hour)}</span>
        <span>This hour</span>
      </div>
      <details className="mt-3 text-sm">
        <summary className="cursor-pointer text-muted">Show as table</summary>
        <table className="mt-2 w-full max-w-sm tabular-nums">
          <thead>
            <tr className="text-left text-muted">
              <th className="font-normal">Hour</th>
              <th className="font-normal">Payments</th>
              <th className="text-right font-normal">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {hourly.toReversed().map((row) => (
              <tr key={row.hour}>
                <td>{time(row.hour)}</td>
                <td>{row.payments}</td>
                <td className="text-right">{dollars(row.usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
