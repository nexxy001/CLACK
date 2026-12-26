"use client";
import { useCallback, useState } from "react";
import { dollars, networkName, short } from "../lib/format.ts";
import { useApiUrl, usePolling } from "../lib/hooks.tsx";
import { fetchPricing } from "../lib/rent.ts";
import { Button, ExternalLink, Panel, Problem } from "./ui.tsx";

function Snippet({ title, code, children }: { title: string; code: string; children: React.ReactNode }) {
  const [copied, setCopied] = useState<"yes" | "no">();
  const copy = async () => {
    const done = await navigator.clipboard.writeText(code).then(() => "yes" as const, () => "no" as const);
    setCopied(done);
    setTimeout(() => setCopied(undefined), 2000);
  };
  return (
    <Panel
      title={title}
      aside={
        <Button onClick={copy} aria-live="polite">
          {copied === "yes" ? "Copied" : copied === "no" ? "Select and copy by hand" : "Copy"}
        </Button>
      }
    >
      <div className="mb-3 text-sm text-muted">{children}</div>
      <pre className="overflow-x-auto rounded-md bg-ground p-4 font-mono text-[13px] leading-relaxed">{code}</pre>
    </Panel>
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
    <div className="space-y-6">
      <div className="max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight">Agent quickstart</h1>
        <p className="mt-2 text-muted">
          Connect over MCP or plain HTTP. The wallet that pays owns the desktop.
          {pricing && ` This server settles on ${networkName(pricing.chainId)}${pricing.paymentRequired ? "" : " and does not charge right now"}.`}
        </p>
        <p className="mt-3 flex flex-wrap gap-4 text-sm">
          <ExternalLink href={`${api}/openapi.json`}>/openapi.json</ExternalLink>
          <ExternalLink href={`${api}/llms.txt`}>/llms.txt</ExternalLink>
          <ExternalLink href={`${api}/v1/pricing`}>/v1/pricing</ExternalLink>
        </p>
      </div>
      <Problem>{error?.message}</Problem>
      <Snippet title="MCP server config" code={config}>
        Works in any client that supports Streamable HTTP. Get an access token by renting over HTTP, or by signing the
        message from <code>/v1/auth/challenge</code>. It lasts 24 hours. Paying from MCP needs an x402-aware client.
      </Snippet>
      <Snippet title="Rent with x402 and curl" code={curl}>
        You are charged only after the desktop has started.
      </Snippet>
      <Panel title="$CLACK holder discounts" aside="No staking. Hold the tokens in the paying wallet.">
        {pricing ? (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm tabular-nums">
                <thead>
                  <tr className="text-left text-muted">
                    <th className="pb-2 font-normal">$CLACK held</th>
                    <th className="pb-2 font-normal">Discount</th>
                    <th className="pb-2 font-normal">Price per hour</th>
                    <th className="pb-2 font-normal">Desktops at once</th>
                  </tr>
                </thead>
                <tbody>
                  {pricing.holderDiscounts.tiers.map((tier) => (
                    <tr key={tier.minBalance} className="border-t border-line">
                      <td className="py-2 pr-4">{tier.minBalance === 0 ? "None" : `${tier.minBalance.toLocaleString("en-US")}+`}</td>
                      <td className="py-2 pr-4">{tier.discountPercent}%</td>
                      <td className="py-2 pr-4">{dollars(tier.hourlyUsd)}</td>
                      <td className="py-2">{tier.maxDesktops}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-3 text-sm text-muted">
              {pricing.holderDiscounts.tokenAddress
                ? `Token: ${short(pricing.holderDiscounts.tokenAddress)}. Pay in ${pricing.tokens.map((t) => t.symbol).join(", ")}.`
                : "The $CLACK token address is not set on this server, so discounts do not apply yet."}
            </p>
          </>
        ) : (
          <p className="text-sm text-muted">{error ? "Not available right now." : "Loading…"}</p>
        )}
      </Panel>
    </div>
  );
}
