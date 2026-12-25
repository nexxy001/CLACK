# @clack/api

The CLACK control plane: desktop leases, x402 billing, live view with human takeover, public stats and the MCP server.

## Run it locally

Docker must be running. From the repository root:

```powershell
pnpm install
pnpm env:init       # creates .env with random secrets; payment is off
pnpm desktop:build  # builds the desktop image, once
pnpm db:up          # starts Postgres on port 54329
pnpm api:dev        # http://localhost:8402, migrates the database itself
pnpm api:smoke      # in a second terminal: drives a real desktop end to end
```

`pnpm --filter @clack/api test` needs neither Docker nor a network. It runs the real migrations on an in-memory Postgres.

To act as a particular wallet by hand, `pnpm --filter @clack/api token 0xYourWallet` prints an access token. Every endpoint is described in `/openapi.json`; `/llms.txt` is the short version for agents.

## Charging for desktops

Set `X402_ENFORCE=true` and `TREASURY_ADDRESS`. On Base Sepolia the public facilitator at x402.org works without an account. It does not support Base Mainnet, so there you need either another `X402_FACILITATOR_URL` or `X402_FACILITATOR_PRIVATE_KEY`, a wallet with a little ETH that submits payments itself.

- A quote is signed by the server, lasts five minutes and is valid for one purchase. A payment can be used once.
- A new desktop is started before the payment is settled, so a failed start costs nothing. A renewal is settled first; if the desktop then fails to start, the worker retries and the hour counts from when it is up.
- The transfer is checked on Base, not taken on the facilitator's word. Stats and receipts only show confirmed transfers.
- A payment with status `unknown` in the `payments` table means the facilitator never answered. Check it by hand.
- NVDAc and ANTc are offered once their address is set and Uniswap v3 can price them. To use another source, pass a `QuoteAdapter` to `createServices`.

## Takeover

`AGENT_CONTROL` is the default. In `HUMAN_CONTROL` the agent's click, type, key and scroll answer `423 human_takeover_active`; screenshot and shell keep working. A takeover waits up to five seconds for the action in progress. The live-view proxy drops viewer input unless a human is in control, and releases held keys on hand-back.

Hand-back records `control.returned`, readable at `GET /v1/desktops/{id}/events` and sent to `webhookUrl`. Webhooks carry `X-Clack-Signature: t=<seconds>,v1=<signature>`, where the signature is the base64url HMAC-SHA256 of `<t>.<body>` keyed with the `webhookSecret` returned on creation.

## When a lease ends

The desktop is stopped with `/data` intact. After `LEASE_ARCHIVE_AFTER_HOURS` it moves into an encrypted snapshot. Renewing brings it back from either state. Only `DELETE …?wipe=true` deletes data.

## Limits

Run one API process. Locks, running actions and open live views are tracked in its memory. Changing `CLACK_AGENT_KEY` or `CLACK_MASTER_KEY` makes existing desktops and snapshots unreadable.
