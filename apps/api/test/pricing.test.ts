import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { loadApiConfig } from "../src/config.ts";
import { PricingService } from "../src/pricing.ts";
import { CLACK, FakeChain, NVDAC } from "./harness.ts";

const WALLET = "0x1111111111111111111111111111111111111111";
const tokens = (n: number) => BigInt(n) * 10n ** 18n;

function create(env: Record<string, string> = {}) {
  const config = loadApiConfig({
    DATABASE_URL: "x",
    CLACK_API_SECRET: "a".repeat(32),
    CLACK_AGENT_KEY: "b".repeat(32),
    X402_ENFORCE: "false",
    PROTOCOL_TOKEN_ADDRESS: CLACK,
    ...env,
  });
  const chain = new FakeChain();
  const clock = { now: 0 };
  return { chain, clock, config, pricing: new PricingService({ config, chain, now: () => clock.now }) };
}

describe("$CLACK holder tiers", () => {
  it.each([
    [tokens(0), 0, 100_000, 2],
    [tokens(10_000) - 1n, 0, 100_000, 2],
    [tokens(10_000), 1000, 90_000, 3],
    [tokens(100_000) - 1n, 1000, 90_000, 3],
    [tokens(100_000), 2500, 75_000, 5],
    [tokens(1_000_000), 5000, 50_000, 10],
    [tokens(9_000_000), 5000, 50_000, 10],
  ])("balance %s gives %i bps off", async (balance, discountBps, hourlyUsdMicros, maxDesktops) => {
    const { chain, pricing } = create();
    chain.balances.set(WALLET, balance);
    expect(await pricing.termsFor(WALLET)).toMatchObject({ discountBps, hourlyUsdMicros, maxDesktops });
  });

  it("rounds a discounted price up, never below what is owed", async () => {
    const { chain, pricing } = create({ DESKTOP_HOURLY_USD: "0.000003" });
    chain.balances.set(WALLET, tokens(1_000_000));
    expect((await pricing.termsFor(WALLET)).hourlyUsdMicros).toBe(2);
  });

  it("caches a balance for a minute, then reads it again", async () => {
    const { chain, clock, pricing } = create();
    chain.balances.set(WALLET, tokens(1_000_000));
    await Promise.all([pricing.termsFor(WALLET), pricing.termsFor(WALLET)]);
    chain.balances.set(WALLET, 0n);
    clock.now = 59_999;
    expect((await pricing.termsFor(WALLET)).discountBps).toBe(5000);
    expect(chain.balanceReads).toBe(1);
    clock.now = 60_000;
    expect((await pricing.termsFor(WALLET)).discountBps).toBe(0);
    expect(chain.balanceReads).toBe(2);
  });

  it("charges list price while Base is unreachable and does not cache that", async () => {
    const { chain, pricing } = create();
    chain.balances.set(WALLET, tokens(1_000_000));
    chain.down = true;
    expect((await pricing.termsFor(WALLET)).discountBps).toBe(0);
    chain.down = false;
    expect((await pricing.termsFor(WALLET)).discountBps).toBe(5000);
  });

  it("gives no discount before the token exists", async () => {
    const { chain, pricing } = create({ PROTOCOL_TOKEN_ADDRESS: "" });
    expect((await pricing.termsFor(WALLET)).discountBps).toBe(0);
    expect(chain.balanceReads).toBe(0);
  });
});

describe("token quotes", () => {
  it("prices USDC exactly and other tokens from the DEX", async () => {
    const { pricing } = create({ NVDAC_ADDRESS: NVDAC });
    const quotes = await pricing.quoteAll(100_000);
    expect(quotes.map((q) => [q.token.symbol, q.amount])).toEqual([
      ["USDC", 100_000n],
      ["NVDAc", 10n ** 15n],
    ]);
  });

  it("does not offer a token that cannot be priced", async () => {
    const { chain, pricing } = create({ NVDAC_ADDRESS: NVDAC });
    chain.tokensPerUsd = undefined;
    expect((await pricing.quoteAll(100_000)).map((q) => q.token.symbol)).toEqual(["USDC"]);
    expect(await pricing.quoteAll(100_000, "NVDAc")).toEqual([]);
  });
});

describe("configuration", () => {
  const base = { DATABASE_URL: "x", CLACK_API_SECRET: "a".repeat(32), CLACK_AGENT_KEY: "b".repeat(32) };
  it("refuses unsafe or impossible payment settings", () => {
    expect(() => loadApiConfig(base)).toThrow(/TREASURY_ADDRESS/);
    expect(() => loadApiConfig({ ...base, X402_ENFORCE: "false", NODE_ENV: "production" })).toThrow(/production/);
    expect(() => loadApiConfig({ ...base, TREASURY_ADDRESS: WALLET, CLACK_NETWORK: "base" })).toThrow(/facilitator/);
  });
  it("pays rent to the treasury, never straight to the router", () => {
    const router = "0x2222222222222222222222222222222222222222";
    expect(() => loadApiConfig({ ...base, FEE_BURN_ROUTER_ADDRESS: router })).toThrow(/TREASURY_ADDRESS/);
    expect(() => loadApiConfig({ ...base, TREASURY_ADDRESS: WALLET, FEE_BURN_ROUTER_ADDRESS: WALLET })).toThrow(/your own wallet/);
    expect(loadApiConfig({ ...base, TREASURY_ADDRESS: WALLET, FEE_BURN_ROUTER_ADDRESS: router })).toMatchObject({
      payTo: WALLET, burnRouter: router, marginBps: 2500, marginForwardMinMicros: 1_000_000,
    });
    expect(() => loadApiConfig({ ...base, TREASURY_ADDRESS: WALLET, PROTOCOL_MARGIN_BPS: "10001" })).toThrow(/PROTOCOL_MARGIN_BPS/);
  });
  it("refuses a treasury key that does not fit", () => {
    const key = generatePrivateKey();
    const env = { ...base, TREASURY_PRIVATE_KEY: key };
    expect(() => loadApiConfig({ ...env, TREASURY_ADDRESS: WALLET })).toThrow(/does not belong/);
    const own = { ...env, TREASURY_ADDRESS: privateKeyToAccount(key).address };
    expect(() => loadApiConfig(own)).not.toThrow();
    expect(() => loadApiConfig({ ...own, X402_FACILITATOR_PRIVATE_KEY: key })).toThrow(/different wallet/);
    expect(() => loadApiConfig({ ...own, REGISTRY_OPERATOR_PRIVATE_KEY: key })).toThrow(/different wallet/);
  });
  it("selects USDC per network", () => {
    expect(loadApiConfig({ ...base, TREASURY_ADDRESS: WALLET })).toMatchObject({
      chainId: 84532, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", usdcDomain: { name: "USDC" },
    });
    expect(
      loadApiConfig({
        ...base, TREASURY_ADDRESS: WALLET, CLACK_NETWORK: "base", X402_FACILITATOR_URL: "https://facilitator.example",
      }),
    ).toMatchObject({
      chainId: 8453, usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", usdcDomain: { name: "USD Coin" },
    });
  });
  it("does not print secret values in errors", () => {
    expect(() => loadApiConfig({ ...base, CLACK_API_SECRET: "hunter2" })).toThrow(/^(?!.*hunter2)/);
  });
});
