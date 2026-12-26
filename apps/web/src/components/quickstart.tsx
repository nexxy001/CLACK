"use client";
import { useCallback, useState } from "react";
import { dollars, networkName, short } from "../lib/format.ts";
import { useApiUrl, usePolling } from "../lib/hooks.tsx";
import { fetchPricing } from "../lib/rent.ts";
import { Icon } from "./icons.tsx";
import { Button, cardClass, ExternalLink, PageTitle, Problem, Waiting } from "./ui.tsx";

function Step({ number, title, children }: { number: number; title: string; children: React.ReactNode }) {
  return (
    <section className={`${cardClass} p-5 sm:p-7`}>
      <div className="flex items-center gap-3">
        <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-full bg-tint font-semibold text-accent">{number}</span>
        <h2 className="text-lg font-semibold">{title}</h2>
      </div>
      <div className="mt-3 space-y-4 text-muted">{children}</div>
    </section>
  );
}

function Snippet({ name, code }: { name: string; code: string }) {
  const [copied, setCopied] = useState<"yes" | "no">();
  const copy = async () => {
    const done = await navigator.clipboard.writeText(code).then(() => "yes" as const, () => "no" as const);
    setCopied(done);
    setTimeout(() => setCopied(undefined), 2000);
  };
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-ground">
      <div className="flex items-center justify-between gap-3 border-b border-line py-2 pr-2 pl-4 text-sm">
        <span>{name}</span>
        <Button onClick={copy} aria-live="polite">
          <Icon name={copied === "yes" ? "check" : "copy"} className="size-4" />
          {copied === "yes" ? "Copied" : copied === "no" ? "Select and copy by hand" : "Copy"}
        </Button>
      </div>
      <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed text-ink">{code}</pre>
    </div>
  );
}

export function Quickstart() {
  const api = useApiUrl();
  const { data: pricing, error } = usePolling(useCallback(() => fetchPricing(api), [api]), 60_000);
  const config = JSON.stringify(
    { mcpServers: { clack: { type: "http", url: `${api}/mcp`, headers: { Authorization: "Bearer YOUR_ACCESS_TOKEN" } } } },
    null,
    2,
  );
  const curl = `# 1. Ask for a desktop. The answer is 402 with signed quotes.
curl -i -X POST ${api}/v1/desktops \\
  -H "content-type: application/json" \\
  -d '{"payerWallet":"0xYOUR_WALLET"}'

# 2. Sign one quote from the PAYMENT-REQUIRED header with any x402 v2
#    client, then repeat the request with the result.
curl -X POST ${api}/v1/desktops \\
  -H "content-type: application/json" \\
  -H "PAYMENT-SIGNATURE: $SIGNED_PAYMENT" \\
  -d '{"payerWallet":"0xYOUR_WALLET"}'

# 3. The answer holds desktop.id and auth.accessToken. Use them to act.
curl -X POST ${api}/v1/desktops/$DESKTOP_ID/actions/shell \\
  -H "authorization: Bearer $ACCESS_TOKEN" \\
  -H "content-type: application/json" \\
  -d '{"command":"echo hello > /data/home/hello.txt"}'`;
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageTitle title="Connect your agent">Two copy-and-paste steps give your AI agent its own desktop.</PageTitle>
      <Problem>{error?.message}</Problem>
      <Step number={1} title="Add CLACK to your agent">
        <p>
          Paste this into your agent&apos;s MCP settings. Replace <code className="text-sm">YOUR_ACCESS_TOKEN</code> with the token you get in step 2.
        </p>
        <Snippet name="MCP setup" code={config} />
        <p className="text-sm">
          Tokens last 24 hours. Your agent can get a new one by signing the message from <code>/v1/auth/challenge</code>. Agents with
          an x402 wallet can also rent through MCP directly.
        </p>
      </Step>
      <Step number={2} title="Rent the first desktop">
        <p>
          {pricing && !pricing.paymentRequired
            ? "This test server is free right now, so the first request is enough."
            : `Your agent pays from its own wallet${pricing ? ` on ${networkName(pricing.chainId)}` : ""}, and only after the desktop has started. The wallet that pays owns the desktop.`}
        </p>
        <Snippet name="Rent with x402 and curl" code={curl} />
      </Step>
      <Step number={3} title="Pay less with $CLACK">
        <p>Keep $CLACK in the wallet that pays and the discount applies by itself. No staking needed.</p>
        {pricing ? (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-ink tabular-nums">
                <thead>
                  <tr className="text-left text-muted">
                    <th className="pr-3 pb-3 font-normal">You hold</th>
                    <th className="pr-3 pb-3 font-normal">Discount</th>
                    <th className="pr-3 pb-3 font-normal">Per hour</th>
                    <th className="pb-3 font-normal">Desktops at once</th>
                  </tr>
                </thead>
                <tbody>
                  {pricing.holderDiscounts.tiers.map((tier) => (
                    <tr key={tier.minBalance} className="border-t border-line">
                      <td className="py-3 pr-3 font-medium">{tier.minBalance === 0 ? "None" : `${tier.minBalance.toLocaleString("en-US")}+`}</td>
                      <td className="py-3 pr-3">
                        {tier.discountPercent ? <span className="rounded-full bg-tint px-2.5 py-1 font-medium whitespace-nowrap text-accent">{tier.discountPercent}% off</span> : "–"}
                      </td>
                      <td className="py-3 pr-3">{dollars(tier.hourlyUsd)}</td>
                      <td className="py-3">{tier.maxDesktops}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-sm">
              {pricing.holderDiscounts.tokenAddress ? (
                <>
                  Pay in {pricing.tokens.map((t) => t.symbol).join(", ")}. $CLACK token{" "}
                  <span className="font-mono text-xs" title={pricing.holderDiscounts.tokenAddress}>{short(pricing.holderDiscounts.tokenAddress)}</span>
                </>
              ) : (
                "$CLACK is not set up on this server yet, so discounts don't apply for now."
              )}
            </p>
          </>
        ) : (
          <Waiting failed={!!error} />
        )}
      </Step>
      <p className="flex flex-wrap gap-x-6 gap-y-2 px-1 text-sm text-muted">
        For developers:
        <ExternalLink href={`${api}/openapi.json`}>/openapi.json</ExternalLink>
        <ExternalLink href={`${api}/llms.txt`}>/llms.txt</ExternalLink>
        <ExternalLink href={`${api}/v1/pricing`}>/v1/pricing</ExternalLink>
      </p>
    </div>
  );
}
