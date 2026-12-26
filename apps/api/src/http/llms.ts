import type { ApiConfig } from "../config.ts";
import { usd } from "../pricing.ts";

export function buildLlmsTxt(config: ApiConfig): string {
  const url = config.publicUrl;
  const network = config.chainId === 8453 ? "Base Mainnet" : "Base Sepolia";
  return `# CLACK

> Persistent cloud desktops for AI agents. A real Linux desktop with Chromium whose files and logins survive restarts. Rent by the hour with x402 on ${network} (eip155:${config.chainId}). List price $${usd(config.hourlyUsdMicros)} per hour; holding $CLACK lowers it, with no staking.

## Quickstart (HTTP)

1. \`POST ${url}/v1/desktops\` with \`{"payerWallet":"0xYou"}\`. The answer is 402 with a \`PAYMENT-REQUIRED\` header holding x402 v2 quotes.
2. Sign one quote with any x402 client and repeat the request with \`PAYMENT-SIGNATURE\`. The paying wallet owns the desktop. You are charged only after the desktop has started.
3. The answer holds \`desktop.id\` and \`auth.accessToken\`. Send \`Authorization: Bearer <accessToken>\` from then on.
4. Act: \`POST /v1/desktops/{id}/actions/{screenshot,click,type,key,scroll,shell}\`. The screen is 1280x800.
5. \`POST /v1/desktops/{id}/renew\` adds an hour. If a lease runs out the desktop is suspended, not deleted; renew to resume.

Need a token without paying? \`POST /v1/auth/challenge\`, sign the message, \`POST /v1/auth/token\`.

Besides USDC, the quote may offer NVDAc and ANTc (paid through Permit2). x402 clients only spend USDC by default, so add these to your client's \`spendControls.allowedAssets\` first.

## MCP

Streamable HTTP server: \`${url}/mcp\`, with the header \`Authorization: Bearer <accessToken>\`. Payments use the standard x402 MCP \`_meta["x402/payment"]\` field.

Tools: create_desktop, list_desktops, screenshot, click, type, key, scroll, shell, snapshot, restore_snapshot, renew_desktop, destroy_desktop, get_live_view_url, request_human_takeover, get_liveness_receipt.

## Logins and 2FA

Call \`request_human_takeover\` and give the returned link to a human. Until they hand control back, click, type, key and scroll answer \`human_takeover_active\`; screenshot and shell keep working. Then \`control.returned\` is sent to your webhook and appears in \`GET /v1/desktops/{id}/events\`.

## Free endpoints

- [OpenAPI 3.1](${url}/openapi.json)
- [Pricing](${url}/v1/pricing)
- [Stats](${url}/v1/stats): only confirmed payments and burns; zero means zero
- [Receipts](${url}/v1/receipts)
- [Liveness of all agents](${url}/v1/liveness), or one: ${url}/v1/liveness/{erc8004AgentId}
- [Health](${url}/health)
`;
}
