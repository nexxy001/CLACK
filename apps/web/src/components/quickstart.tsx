"use client";
import { useCallback, useState } from "react";
import { dollars, networkName, short } from "../lib/format.ts";
import { useApiUrl, usePolling } from "../lib/hooks.tsx";
import { fetchPricing } from "../lib/rent.ts";
import { Button, Container, ExternalLink, PageTitle, Problem, Section, Waiting } from "./ui.tsx";

const Step = ({ number, title, children }: { number: number; title: string; children: React.ReactNode }) => (
  <Section
    rule
    title={
      <>
        <span className="mb-1 block normal-nums text-accent">{number}</span>
        {title}
      </>
    }
  >
    <div className="space-y-5 text-muted">{children}</div>
  </Section>
);

function Snippet({ name, code }: { name: string; code: string }) {
  const [copied, setCopied] = useState<"yes" | "no">();
  const copy = async () => {
    const done = await navigator.clipboard.writeText(code).then(() => "yes" as const, () => "no" as const);
    setCopied(done);
    setTimeout(() => setCopied(undefined), 2000);
  };
  return (
    <div className="rounded-lg bg-surface">
      <div className="flex items-center justify-between gap-3 border-b border-line py-2.5 pr-2.5 pl-5 text-sm">
        <span className="font-semibold text-ink">{name}</span>
        <Button kind="ink" size="small" onClick={copy} aria-live="polite">
          {copied === "yes" ? "Copied" : copied === "no" ? "Select and copy by hand" : "Copy"}
        </Button>
      </div>
      <pre className="overflow-x-auto p-5 font-mono text-[13px] leading-relaxed text-ink">{code}</pre>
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
    <>
      <Container className="space-y-6 py-12 sm:py-16">
        <PageTitle title="Connect your agent">Two copy-and-paste steps give your AI agent its own desktop.</PageTitle>
        <Problem>{error?.message}</Problem>
      </Container>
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
              <table className="w-full text-ink max-sm:text-sm">
                <thead>
                  <tr className="text-left text-sm text-muted">
                    <th className="pr-3 pb-3 font-normal">You hold</th>
                    <th className="pr-3 pb-3 font-normal">Discount</th>
                    <th className="pr-3 pb-3 font-normal">Per hour</th>
                    <th className="pb-3 font-normal">Desktops at once</th>
                  </tr>
                </thead>
                <tbody>
                  {pricing.holderDiscounts.tiers.map((tier) => (
                    <tr key={tier.minBalance} className="border-t border-line">
                      <td className="py-4 pr-3 font-semibold">{tier.minBalance === 0 ? "None" : `${tier.minBalance.toLocaleString("en-US")}+`}</td>
                      <td className="py-4 pr-3">
                        {tier.discountPercent ? <span className="font-semibold whitespace-nowrap text-accent">{tier.discountPercent}% off</span> : "–"}
                      </td>
                      <td className="py-4 pr-3">{dollars(tier.hourlyUsd)}</td>
                      <td className="py-4">{tier.maxDesktops}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-sm">
              {pricing.holderDiscounts.tokenAddress ? (
                <>
                  Pay in {pricing.tokens.map((t) => t.symbol).join(", ")}. $CLACK token{" "}
                  <span title={pricing.holderDiscounts.tokenAddress}>{short(pricing.holderDiscounts.tokenAddress)}</span>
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
      <Section rule title="For developers">
        <p className="flex flex-wrap gap-x-8 gap-y-2">
        <ExternalLink href={`${api}/openapi.json`}>/openapi.json</ExternalLink>
        <ExternalLink href={`${api}/llms.txt`}>/llms.txt</ExternalLink>
        <ExternalLink href={`${api}/v1/pricing`}>/v1/pricing</ExternalLink>
        </p>
      </Section>
    </>
  );
}
