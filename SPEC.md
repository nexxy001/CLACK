# Persistent Cloud Desktops for AI Agents on Base — Master Build Spec

**One-liner:**
ERC-8004 gave Base agents an identity. x402 gave them a wallet. This gives them an always-on computer — a persistent Linux GUI desktop with saved Chrome logins that agents rent and renew themselves by the hour on Base.

Build this as a clean, modular **TypeScript + Solidity + Docker** monorepo (`pnpm` workspaces) that runs end-to-end locally on Windows (Docker Desktop + WSL2, 16 GB RAM friendly) and deploys cleanly to **Base Mainnet (8453)** / **Base Sepolia (84532)**, with **zero mocked stats** and **zero hardcoded secrets**.

---

## 1. Monorepo Structure (`pnpm` workspaces)
- `apps/api` — Fastify (or Hono) TypeScript control plane: desktop lifecycle manager, x402 hourly payment middleware, Streamable HTTP MCP server (`/mcp`), OpenAPI 3.1 (`/openapi.json`), `/llms.txt`, WebSocket noVNC live-view proxy, and 5-second human-takeover lock.
- `apps/web` — Next.js (App Router, Tailwind CSS) public dashboard, live desktop viewer (embedded noVNC canvas + "Take Control / Hand Back" toggle), snapshot controls, ERC-8004 liveness feed, and real x402 revenue & burn tracker.
- `packages/desktop-runtime` — Hardened Linux GUI desktop container (`Dockerfile.desktop`: Ubuntu/Debian + Xvfb + Openbox + Chromium with persistent `--user-data-dir` + x11vnc + websockify + local control daemon) + host-side encrypted persistent volume & snapshot manager.
- `packages/contracts` — Foundry Solidity contracts (`^0.8.24`) targeting Base Mainnet (`8453`) and Base Sepolia (`84532`).
- `packages/demo-agent` — Runnable TypeScript MCP + x402 consumer agent proving end-to-end desktop spin-up, browser/GUI automation, snapshot, liveness verification, and hourly renewal.

---

## 2. Version Pins & Environment Rules
- **MCP SDK:** Pin `@modelcontextprotocol/sdk` to **v1 (`^1.x`)** across the monorepo so `@x402/mcp` resolves cleanly without v2 breaking changes.
- **Secrets:** All private keys, encryption master keys, DB credentials, and API keys must come strictly from `.env` (never hardcoded). Provide a complete `.env.example`.
- **No Mocked Data:** All stats, receipts, liveness checks, and burn totals must read strictly from Postgres + Base RPC. Show `0` honestly when there is no activity yet.

---

## 3. Base Network & Settlement Configuration
- **Primary Network:** Base Mainnet (Chain ID `8453`, env `BASE_RPC_URL`, Explorer `https://basescan.org`)
- **Test Network:** Base Sepolia (Chain ID `84532`, env `BASE_SEPOLIA_RPC_URL`)
- **Settlement Tokens:**
  - USDC on Base Mainnet: `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` (6 decimals, env `USDC_ADDRESS`)
  - Optional tokenized stock payment tokens: `NVDAc` (env `NVDAC_ADDRESS`) and `ANTc` (env `ANTC_ADDRESS`) with a pluggable Base DEX/quote pricing adapter so agents can pay hourly rent in USDC, NVDAc, or ANTc via x402.
- **Zero-Staking Token Utility (`$TOKEN`, env `PROTOCOL_TOKEN_ADDRESS`):**
  - API reads live ERC-20 `balanceOf(payerWallet)` on Base (short-TTL cached) to unlock discounted hourly rates and higher concurrent desktop limits — no staking contract or token lockup required.

---

## 4. Persistent Encrypted Linux GUI Runtime (`packages/desktop-runtime`)
Build a real, runnable GUI desktop container image (`Dockerfile.desktop`) and TypeScript orchestrator (`dockerode`, behind a clean `RuntimeDriver` interface ready for Firecracker/Fly/Kubernetes later):
- **Real GUI stack:** Xvfb (`1280x800x24`) + Openbox window manager + Chromium launched with persistent `--user-data-dir=/data/chrome-profile` so cookies, logins, and tabs survive restarts and snapshots.
- **Persistent storage & host-side encryption (fixes container capability conflict):**
  - Each desktop gets an isolated persistent volume mounted at `/data`.
  - Perform per-desktop envelope encryption **on the host** (`gocryptfs` with per-desktop key derived from agent-scoped secret + KMS/env master key) before bind-mounting the decrypted mountpoint into the container. This keeps the container strictly non-root with dropped Linux capabilities (no `SYS_ADMIN` / FUSE required inside the untrusted desktop container).
  - Support `ENCRYPTION_MODE=gocryptfs|dev-local` (`gocryptfs` required on Linux production hosts; `dev-local` uses standard Docker named volumes with encrypted-at-rest snapshot archives so local Windows Docker Desktop development works cleanly without host FUSE).
- **One-click snapshots:**
  - Snapshot `/data` (files + Chrome profile + desktop state) into versioned AES-256-GCM encrypted archives with instant restore into a new or existing desktop.
- **In-container Agent Control Daemon** (internal Docker network only, per-desktop bearer token):
  - `screenshot` (PNG/WebP base64 or file)
  - `click(x, y, button)` / `double_click(x, y)` / `drag` / `scroll(x, y, dx, dy)` via `xdotool`
  - `type(text)` / `key(combo)` via `xdotool`
  - `shell(command, timeoutMs)` running as non-root desktop user
- **Resource & security hardening:**
  - Strict cgroup limits configurable via env: default `DESKTOP_RAM_MB=1536` and `DESKTOP_CPUS=1.5` for local dev (16 GB laptop friendly), scalable to `2048–4096` MB and `2` vCPU in production.
  - Non-root execution, dropped Linux capabilities (`cap_drop: ALL`), isolated bridge network, and automatic suspend/archive when hourly lease expires.

---

## 5. Live View + 5-Second Human Takeover (`apps/api` + `apps/web`)
- Authenticated WebSocket proxy in `apps/api` (`/v1/desktops/:id/vnc`) forwarding to the desktop's internal `websockify`/`x11vnc` stream.
- **Human Takeover Lock state machine:**
  - Default: `AGENT_CONTROL` (viewer is read-only; agent MCP GUI tools work normally).
  - When a human clicks **"Take Control"** in the web UI (or an agent calls `request_human_takeover` for a 2FA/login wall):
    - Mode switches to `HUMAN_CONTROL`; agent `click`/`type`/`key`/`scroll` calls pause cleanly with structured `human_takeover_active` status (no fighting over mouse/keyboard).
    - Human logs in / completes 2FA directly inside the browser canvas.
    - Clicking **"Hand Control Back"** immediately restores `AGENT_CONTROL` and emits an event/webhook so the agent resumes seamlessly.

---

## 6. Control Plane API, x402 Billing & ERC-8004 Liveness (`apps/api`)
Use Postgres (via Drizzle ORM or Prisma) for desktop leases, snapshots, x402 payment receipts, and uptime heartbeats.

**Core Endpoints:**
- `POST /v1/desktops` — Provision a new persistent desktop (x402-gated for first hour; optional `erc8004AgentId`, `paymentToken: USDC|NVDAc|ANTc`, `snapshotId`).
- `GET /v1/desktops` — List desktops owned by authenticated wallet / ERC-8004 agent.
- `POST /v1/desktops/:id/renew` — Extend hourly lease via x402 payment.
- `POST /v1/desktops/:id/snapshot` & `POST /v1/desktops/:id/restore` — Create/restore encrypted snapshots.
- `POST /v1/desktops/:id/actions/{screenshot,click,type,key,scroll,shell}` — Execute GUI or shell actions.
- `POST /v1/desktops/:id/takeover` — Toggle `HUMAN_CONTROL` / `AGENT_CONTROL`.
- `DELETE /v1/desktops/:id` — Gracefully stop and wipe/archive desktop.

**Public Discovery, Liveness & Transparency Endpoints (free, no x402):**
- `GET /health`
- `GET /v1/pricing` — Live hourly pricing in USDC/NVDAc/ANTc + `$TOKEN` holder discount tiers & concurrency limits.
- `GET /v1/liveness/:erc8004AgentId` — Verifiable live probe + signed uptime heartbeat receipt proving the agent's desktop & endpoint are alive right now.
- `GET /v1/stats` — Live active desktops, total billed hours, real x402 USD/USDC/NVDAc/ANTc revenue, and onchain buyback/burn totals (DB + Base RPC only, never mocked).
- `GET /v1/receipts` — Recent verified x402 rental & burn tx hashes linking to Basescan.
- `GET /openapi.json` — Complete OpenAPI 3.1 specification.
- `GET /llms.txt` — Agent-readable quickstart for Base agents.

**x402 Enforcement:**
- Support `X402_ENFORCE=true|false` (default `true` in production; `false` allowed for local dev testing).
- Verify onchain Base payment receipts (USDC / NVDAc / ANTc transfer to `FeeBurnRouter` / treasury) and apply holder discount automatically when payer holds `>=` tier threshold of `$TOKEN`.

---

## 7. Streamable HTTP MCP Server (`/mcp`)
Mount an official `@modelcontextprotocol/sdk` (`^1.x`) Streamable HTTP MCP server at `/mcp` exposing these 15 tools with strict Zod/JSON schemas:
`create_desktop`, `list_desktops`, `screenshot`, `click`, `type`, `key`, `scroll`, `shell`, `snapshot`, `restore_snapshot`, `renew_desktop`, `destroy_desktop`, `get_live_view_url`, `request_human_takeover`, `get_liveness_receipt`.

---

## 8. Base Smart Contracts (`packages/contracts` — Foundry, Solidity `^0.8.24`)
Target Base Sepolia (`84532`) and Base Mainnet (`8453`), using OpenZeppelin `Ownable2Step`, `ReentrancyGuard`, `SafeERC20`, and custom errors:

1. **`DesktopBillingRegistry.sol`**
   - Binds `desktopId` (`bytes32`) to an owner wallet and optional `erc8004AgentId` (`uint256`).
   - Records hourly x402 rental/renewal receipts and signed uptime heartbeat checkpoints onchain with indexed events.
   - View helpers: `getDesktopBinding(bytes32 desktopId)` and `getLatestHeartbeat(uint256 erc8004AgentId)`.

2. **`FeeBurnRouter.sol`**
   - Receives protocol margin from hourly desktop rentals (USDC / NVDAc / ANTc).
   - Enforces transparent, bounded split configuration: default `8000` bps (80%) buyback & burn, `2000` bps (20%) permanent `$TOKEN/NVDAc` or `$TOKEN/USDC` LP allocation.
   - **Safe two-mode execution (fixes unsafe swap stub):**
     - `accrueAndSplit(address token, uint256 amount)`: splits incoming tokens into exact 80/20 accounting buckets (`burnReserve[token]` and `lpReserve[token]`, zero dust loss) so v1 works immediately even before a DEX pool is live.
     - `executeBuybackAndBurn(address token, uint256 amountIn, uint256 minTokenOut, uint256 deadline)` + `allocateLp(...)`: executes swaps through a pluggable `ISwapAdapter` (Uniswap v3 / Aerodrome on Base) with mandatory non-zero `minTokenOut` slippage check and `deadline`, burning purchased `$TOKEN` via `ERC20Burnable.burn` or dead address `0x000000000000000000000000000000000000dEaD`.
   - Tracks cumulative revenue, `totalBurned`, and `totalLpAllocated` onchain with clean events.

Include comprehensive Foundry unit & fuzz tests (`forge test -vvv`) and `script/DeployBase.s.sol` reading RPC and private key strictly from env / `--account`.

---

## 9. Public Dashboard & Live Takeover UI (`apps/web`)
Minimalist Next.js (App Router, Tailwind CSS) dashboard:
- **Overview & Live Telemetry:** Active desktops, live ERC-8004 uptime status, real x402 hourly revenue, cumulative `$TOKEN` burned, and Basescan receipt links (honest `0` when empty).
- **Desktop Console:** Embedded live noVNC stream, prominent **"Take Control (2FA / Login)"** and **"Hand Control Back to Agent"** toggle with live status indicator, snapshot manager (create/list/restore), lease countdown + **"Renew 1 Hour"**.
- **Agent Quickstart:** Copyable MCP server JSON config, x402 `curl` snippet, `$TOKEN` discount tier table, and `/openapi.json` + `/llms.txt` links.

---

## 10. Runnable Demo Agent (`packages/demo-agent`) & Final Deliverables
- TypeScript script connecting to `/mcp` (+ x402), calling `create_desktop`, navigating Chromium to a live site, capturing a screenshot, running a shell command to persist a file in `/data`, creating a snapshot, verifying its ERC-8004 liveness receipt, and printing verified output.
- Root `docker-compose.yml` (Postgres + API + Web + desktop-runtime image build), complete `.env.example`, `README.md` with exact Windows PowerShell / WSL2 commands, and passing `pnpm typecheck`, `pnpm build`, Vitest suite, and `forge test -vvv`.
