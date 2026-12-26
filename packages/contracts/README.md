# @clack/contracts

Foundry contracts for Base Mainnet (8453) and Base Sepolia (84532).

| Contract | What it does |
|---|---|
| `DesktopBillingRegistry` | Public record of desktops, their owners and ERC-8004 agents, x402 receipts and signed heartbeats. Holds no funds. |
| `FeeBurnRouter` | Receives the protocol margin of the rent and splits it, by default 80% to buy back and burn $CLACK and 20% to permanent liquidity. |
| `UniswapV3Adapter` | Runs the router's swaps and holds its liquidity. An Aerodrome adapter can be added behind the same `ISwapAdapter`. |

## Test

Install [Foundry](https://getfoundry.sh), on Windows inside WSL. From the repository root:

```powershell
pnpm install
pnpm contracts:test
```

To also run against the real Uniswap contracts on a fork:

```powershell
$env:FORK_RPC_URL = "https://base-sepolia-rpc.publicnode.com"; pnpm contracts:test
```

`pnpm forge <args>` runs any other forge command. It passes the contract settings from the root `.env`, and no other secrets.

## How rent becomes burns

1. x402 pays rent to the treasury. The API forwards the protocol margin, 25% by default, with `accrueAndSplit`. The rest pays for hosting and never reaches the router.
2. `accrueAndSplit` divides the margin into `burnReserve` and `lpReserve`. Every unit is counted; a rounding remainder goes to liquidity. This needs no DEX. Tokens transferred here directly show as `pendingRevenue(token)` until anyone calls `sync(token)`, which splits them the same way.
3. Once $CLACK has a pool, the keeper calls `executeBuybackAndBurn` and `allocateLp`. Both sync first and need a deadline and non-zero minimums, which must come from an offchain quote.

`allocateLp` swaps half of the amount for $CLACK and pairs it with the rest. Unused rent returns to the reserve and unused $CLACK is burned. The position has no withdraw function; `collectPoolFees`, open to anyone, sends its trading fees back to the router.

## Trust

- Nobody, the owner included, can withdraw from the router. The split can only move between 50% and 90% for burning.
- The owner can replace the adapter, and a malicious adapter with a careless minimum could take reserves. Use a multisig, ideally behind a timelock, as owner on mainnet.
- Payment tokens can be added but never removed. Tokens sent to the router that are not accepted stay there until they are.
- A desktop's binding is permanent. The registry checks agent ownership when binding, not afterwards.

## Deploy

Fill in the contract settings in the root `.env`. On mainnet every one is required. On Base Sepolia roles default to the deployer, and a blank `PROTOCOL_TOKEN_ADDRESS` deploys a worthless test token.

Store the deployer key encrypted once, in a terminal of your own:

```powershell
wsl -e bash -lc "~/.foundry/bin/cast wallet import clack-deployer --interactive"
```

Without `--broadcast` this only simulates:

```powershell
pnpm forge script script/DeployBase.s.sol --rpc-url base_sepolia --account clack-deployer --broadcast
```

`--rpc-url base` selects mainnet. Both read `BASE_RPC_URL` or `BASE_SEPOLIA_RPC_URL`, which must be set.

Afterwards:

1. If the owner is not the deployer, call `acceptOwnership()` on all three contracts from it.
2. Put `BILLING_REGISTRY_ADDRESS`, `REGISTRY_OPERATOR_PRIVATE_KEY`, `FEE_BURN_ROUTER_ADDRESS`, `FEE_BURN_ROUTER_START_BLOCK` and `PROTOCOL_TOKEN_ADDRESS` in `.env` and restart the API. With `TREASURY_PRIVATE_KEY` set, it then forwards the protocol margin to the router. The operator needs a little ETH to write to the registry.
3. When the pool exists, call `setRoute(token, path, lpFee)` on the adapter for each payment token.
