# CLACK ($CLACK)

Persistent cloud desktops that AI agents rent by the hour on [Base](https://base.org).

ERC-8004 gave agents an identity and x402 gave them a wallet. CLACK gives them a computer: a real Linux desktop with Chromium, whose files and logins are still there next time. Agents drive it over MCP or HTTP, pay for it with x402, and can hand the mouse to a human for a login or a 2FA code.

## How it fits together

```mermaid
flowchart LR
  agent[AI agent] -->|MCP or HTTP + x402| api
  human[Human] --> web[apps/web<br>dashboard and console]
  web -->|HTTP and live view| api[apps/api<br>control plane]
  api --> db[(Postgres)]
  api -->|Docker| desktop[Desktop containers<br>packages/desktop-runtime]
  api -->|rent| treasury[Treasury wallet]
  treasury -->|25% margin| router[FeeBurnRouter]
  router -->|80%| burn[Buy back and burn $CLACK]
  router -->|20%| lp[Permanent liquidity]
  api -->|bindings, receipts, heartbeats| registry[DesktopBillingRegistry]
```

| Folder | What it is |
|---|---|
| [`apps/api`](apps/api/README.md) | Leases, x402 billing, live view with human takeover, MCP server, public stats |
| `apps/web` | Next.js dashboard, desktop console and agent setup guide |
| [`packages/desktop-runtime`](packages/desktop-runtime/README.md) | Desktop image, container driver, encryption and snapshots |
| [`packages/contracts`](packages/contracts/README.md) | `DesktopBillingRegistry`, `FeeBurnRouter` and the Uniswap v3 adapter |
| `packages/demo-agent` | An agent that rents and uses a desktop end to end |

The dashboard shows only what is in Postgres and confirmed on Base. Where nothing happened yet, it says 0.

## Run it on Windows

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/) with the WSL2 backend, [Node.js](https://nodejs.org) 22.18 or newer, and Git. 16 GB of memory is enough for a few desktops. In PowerShell:

```powershell
wsl --install            # once, if WSL2 is missing; then restart Windows
npm install -g pnpm@10.12.1
git clone https://github.com/nexxy001/CLACK.git
cd CLACK
pnpm install
pnpm env:init            # writes .env with random secrets; desktops are free
pnpm stack:up            # builds and starts everything; slow the first time
pnpm demo --keep         # an agent rents a desktop and uses it
```

`pnpm demo` prints a "Watch it live" link. Open it to see the desktop, take control and hand it back.

| Address | What |
|---|---|
| http://localhost:3000 | Dashboard |
| http://localhost:8402/openapi.json | API description |
| http://localhost:8402/mcp | MCP server |

`pnpm stack:down` stops the services and keeps all data. Rented desktops are containers of their own (`docker ps`), and the API stops them when their lease ends, so end them first or start the stack again later.

After pulling a new version, run `pnpm env:init` again. It adds new settings to `.env` and changes none.

### Sign in to the dashboard

Sign in with the browser wallet that owns the desktops. Without one, print an access token for any address and paste it under "Use an access token":

```powershell
pnpm --filter @clack/api token 0xYourWalletAddress
```

### Work on the code

Run the services outside Docker, each in its own terminal, for reloads on save. Stop the full stack first, as it uses the same ports.

```powershell
pnpm desktop:build
pnpm db:up
pnpm api:dev
pnpm web:dev
```

### Inside WSL2

The commands are the same in a WSL2 shell with Docker Desktop's WSL integration enabled. Clone into the Linux file system (`~/CLACK`), not `/mnt/c`, which is much slower.

## Test

```powershell
pnpm typecheck
pnpm build
pnpm test                # no Docker or network needed
pnpm contracts:test      # needs Foundry
pnpm api:smoke           # drives a real desktop; needs the stack running
```

Install Foundry once. On Windows it goes inside WSL, where `pnpm contracts:test` finds it:

```powershell
wsl -e bash -lc "curl -L https://foundry.paradigm.xyz | bash && ~/.foundry/bin/foundryup"
```

To include the real Uniswap contracts, set `FORK_RPC_URL=https://base-sepolia-rpc.publicnode.com` in `.env`.

## Deploy to Base Sepolia

Use separate, new wallets: a deployer, a treasury and a registry operator. Give the deployer, the operator and the treasury a little test ETH. Never paste a private key into a chat or a command line.

1. Create each wallet, and store the deployer's key encrypted:

   ```powershell
   wsl -e bash -lc "~/.foundry/bin/cast wallet new"
   ```

   ```powershell
   wsl -e bash -lc "~/.foundry/bin/cast wallet import clack-deployer --interactive"
   ```

2. Set these in `.env`. `HEARTBEAT_SIGNER_ADDRESS` is `heartbeatSigner` from http://localhost:8402/health.

   ```ini
   CLACK_NETWORK=base-sepolia
   BASE_SEPOLIA_RPC_URL=https://sepolia.base.org
   HEARTBEAT_SIGNER_ADDRESS=0x...
   REGISTRY_OPERATOR_ADDRESS=0x...
   ```

3. Simulate, then deploy by adding `--broadcast`. A blank `PROTOCOL_TOKEN_ADDRESS` also deploys a worthless test $CLACK.

   ```powershell
   pnpm forge script script/DeployBase.s.sol --rpc-url base_sepolia --account clack-deployer
   ```

   ```powershell
   pnpm forge script script/DeployBase.s.sol --rpc-url base_sepolia --account clack-deployer --broadcast
   ```

4. Put the printed addresses and the two service keys in `.env`:

   ```ini
   BILLING_REGISTRY_ADDRESS=0x...
   REGISTRY_OPERATOR_PRIVATE_KEY=0x...
   FEE_BURN_ROUTER_ADDRESS=0x...
   FEE_BURN_ROUTER_START_BLOCK=...
   PROTOCOL_TOKEN_ADDRESS=0x...
   TREASURY_ADDRESS=0x...
   TREASURY_PRIVATE_KEY=0x...
   X402_ENFORCE=true
   ```

5. Restart with `pnpm stack:up`. Then rent as a paying agent: fund a third wallet with [test USDC](https://faucet.circle.com) and a little test ETH, set it as `DEMO_AGENT_PRIVATE_KEY`, and run:

   ```powershell
   pnpm demo:register
   ```

   Put the `DEMO_ERC8004_AGENT_ID` it prints in `.env`, then:

   ```powershell
   pnpm demo --renew
   ```

The dashboard then shows the payments, and within about a minute the registry records. The margin is forwarded once `MARGIN_FORWARD_MIN_USD` has built up.

## Deploy to Base Mainnet

The contracts are tested but **not audited**. Get a review before real money goes through them.

1. Set `CLACK_NETWORK=base` and your own `BASE_RPC_URL`. These are required: `CONTRACT_OWNER_ADDRESS` (a multisig), `REGISTRY_OPERATOR_ADDRESS`, `BUYBACK_KEEPER_ADDRESS`, `HEARTBEAT_SIGNER_ADDRESS` and `PROTOCOL_TOKEN_ADDRESS`. Set `HEARTBEAT_SIGNER_PRIVATE_KEY` to a key of its own.

2. Simulate, check the output, then add `--broadcast`:

   ```powershell
   pnpm forge script script/DeployBase.s.sol --rpc-url base --account clack-deployer
   ```

3. Call `acceptOwnership()` on all three contracts from the multisig. Fill in the addresses and keys as on Sepolia.

4. Choose who settles payments, because the public x402.org facilitator does not support mainnet: either `X402_FACILITATOR_URL` of a provider, or `X402_FACILITATOR_PRIVATE_KEY`, a wallet with a little ETH.

5. Once $CLACK has a pool, set the adapter's routes and run buybacks as described in the [contracts README](packages/contracts/README.md).

### Host it on a Linux server

`docker-compose.yml` is for local use. It gives the API the Docker socket, publishes only on localhost and does not encrypt running desktops. On a server:

- Run the API on the host, under systemd, with `NODE_ENV=production` and `ENCRYPTION_MODE=gocryptfs`. The [runtime README](packages/desktop-runtime/README.md#linux-production-hosts) lists what the host needs, including the firewall for desktops.

  ```bash
  pnpm install --frozen-lockfile && pnpm build && pnpm desktop:build
  NODE_ENV=production node apps/api/dist/main.js
  ```

- Run the dashboard with `pnpm --filter @clack/web start`, or from its Docker image.
- Put both behind a reverse proxy with HTTPS that also forwards WebSockets. Set `PUBLIC_API_URL`, `WEB_PUBLIC_URL` and `TRUST_PROXY=true`.
- Back up Postgres, the snapshots in `CLACK_STORAGE_ROOT`, and `CLACK_MASTER_KEY` and `CLACK_AGENT_KEY`. Without both keys, no desktop or snapshot can be read.

## Security

- Every setting and secret comes from `.env`, which Git ignores. [`.env.example`](.env.example) describes all of them.
- A live-view link lets anyone who has it control that desktop for 30 minutes.
- `X402_ENFORCE=false` makes desktops free. It is refused in production.
- The treasury, facilitator and registry operator are hot wallets. Keep little in them, and use a different one for each.
