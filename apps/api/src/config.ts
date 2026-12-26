import { createHmac } from "node:crypto";
import { getAddress, isAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";

const flag = (fallback: boolean) =>
  z
    .enum(["true", "false"])
    .default(fallback ? "true" : "false")
    .transform((value) => value === "true");
const int = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);
const address = z
  .string()
  .refine((value) => isAddress(value, { strict: false }), "must be a 0x address")
  .transform((value) => getAddress(value.toLowerCase()));
const privateKey = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte key")
  .transform((value) => value as Hex);
/** A dollar amount, read as millionths. */
const dollars = (fallback: string, minMicros: number) =>
  z
    .string()
    .regex(/^\d{1,4}(\.\d{1,6})?$/, "must be a dollar amount such as 0.10")
    .default(fallback)
    .transform((value) => Math.round(Number(value) * 1_000_000))
    .refine((micros) => micros >= minMicros, "is too small");
const origin = z.url({ protocol: /^https?$/ }).transform((value) => value.replace(/\/+$/, ""));

const tiersSchema = z.array(
  z.strictObject({
    minTokens: z.number().int().positive(),
    discountBps: z.number().int().min(0).max(9_900),
    maxDesktops: z.number().int().positive(),
  }),
);
export type DiscountTier = z.infer<typeof tiersSchema>[number];

const DEFAULT_TIERS: DiscountTier[] = [
  { minTokens: 10_000, discountBps: 1000, maxDesktops: 3 },
  { minTokens: 100_000, discountBps: 2500, maxDesktops: 5 },
  { minTokens: 1_000_000, discountBps: 5000, maxDesktops: 10 },
];

const schema = z.object({
  NODE_ENV: z.string().optional(),
  HOST: z.string().default("127.0.0.1"),
  PORT: int(8402, 0, 65_535),
  PUBLIC_API_URL: origin.default("http://localhost:8402"),
  WEB_PUBLIC_URL: origin.optional(),
  DATABASE_URL: z.string({ error: "is required" }),
  CLACK_API_SECRET: z.string({ error: "is required" }).min(32),
  CLACK_AGENT_KEY: z.string({ error: "is required" }).min(32),

  CLACK_NETWORK: z.enum(["base", "base-sepolia"]).default("base-sepolia"),
  BASE_RPC_URL: z.url().default("https://mainnet.base.org"),
  BASE_SEPOLIA_RPC_URL: z.url().default("https://sepolia.base.org"),
  USDC_ADDRESS: address.default("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
  USDC_SEPOLIA_ADDRESS: address.default("0x036CbD53842c5426634e7929541eC2318f3dCF7e"),
  NVDAC_ADDRESS: address.optional(),
  NVDAC_POOL_FEE: int(3000, 1, 1_000_000),
  ANTC_ADDRESS: address.optional(),
  ANTC_POOL_FEE: int(3000, 1, 1_000_000),
  PROTOCOL_TOKEN_ADDRESS: address.optional(),
  ERC8004_REGISTRY_ADDRESS: address.optional(),

  X402_ENFORCE: flag(true),
  TREASURY_ADDRESS: address.optional(),
  TREASURY_PRIVATE_KEY: privateKey.optional(),
  PROTOCOL_MARGIN_BPS: int(2500, 0, 10_000),
  MARGIN_FORWARD_MIN_USD: dollars("1", 0),
  FEE_BURN_ROUTER_ADDRESS: address.optional(),
  FEE_BURN_ROUTER_START_BLOCK: int(0, 0, Number.MAX_SAFE_INTEGER),
  BILLING_REGISTRY_ADDRESS: address.optional(),
  REGISTRY_OPERATOR_PRIVATE_KEY: privateKey.optional(),
  REGISTRY_HEARTBEAT_MINUTES: int(60, 1, 10_080),
  X402_FACILITATOR_URL: origin.default("https://x402.org/facilitator"),
  X402_FACILITATOR_API_KEY: z.string().optional(),
  X402_FACILITATOR_PRIVATE_KEY: privateKey.optional(),

  DESKTOP_HOURLY_USD: dollars("0.10", 1),
  BASE_MAX_DESKTOPS: int(2, 1, 1000),
  CLACK_DISCOUNT_TIERS: z
    .string()
    .transform((value, context) => {
      try {
        return JSON.parse(value) as unknown;
      } catch {
        context.addIssue({ code: "custom", message: "must be JSON" });
        return z.NEVER;
      }
    })
    .pipe(tiersSchema)
    .optional(),
  MAX_ACTIVE_DESKTOPS: int(4, 1, 10_000),
  MAX_SNAPSHOTS_PER_DESKTOP: int(10, 1, 1000),
  LEASE_ARCHIVE_AFTER_HOURS: int(168, 1, 8760),
  LEASE_SWEEP_SECONDS: int(30, 1, 3600),

  HEARTBEAT_SIGNER_PRIVATE_KEY: privateKey.optional(),
  RATE_LIMIT_PER_MINUTE: int(300, 1, 1_000_000),
  TRUST_PROXY: flag(false),
  WEBHOOK_ALLOW_PRIVATE: flag(false),
});

export type ApiConfig = ReturnType<typeof loadApiConfig>;

export function loadApiConfig(env: Record<string, string | undefined> = process.env) {
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
  const parsed = schema.safeParse(present);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration: ${issues.join("; ")}`);
  }
  const e = parsed.data;
  const production = e.NODE_ENV === "production";
  const mainnet = e.CLACK_NETWORK === "base";
  const payTo = e.TREASURY_ADDRESS;

  const fail = (message: string): never => {
    throw new Error(`Invalid configuration: ${message}`);
  };
  if (!e.X402_ENFORCE && production) fail("X402_ENFORCE=false is refused in production");
  if (e.X402_ENFORCE && !payTo) {
    fail("X402_ENFORCE=true needs TREASURY_ADDRESS to be paid to");
  }
  if (payTo && payTo === e.FEE_BURN_ROUTER_ADDRESS) {
    fail("TREASURY_ADDRESS must be your own wallet. The router cannot return funds for hosting");
  }
  if (e.TREASURY_PRIVATE_KEY) {
    if (privateKeyToAccount(e.TREASURY_PRIVATE_KEY).address !== payTo) {
      fail("TREASURY_PRIVATE_KEY does not belong to TREASURY_ADDRESS");
    }
  }
  // Two services sending from one wallet would take each other's nonces.
  const senders = {
    TREASURY_PRIVATE_KEY: e.TREASURY_PRIVATE_KEY,
    X402_FACILITATOR_PRIVATE_KEY: e.X402_FACILITATOR_PRIVATE_KEY,
    REGISTRY_OPERATOR_PRIVATE_KEY: e.REGISTRY_OPERATOR_PRIVATE_KEY,
  };
  const names = new Map<string, string>();
  for (const [name, key] of Object.entries(senders)) {
    if (!key) continue;
    const other = names.get(key.toLowerCase());
    if (other) fail(`${name} and ${other} must be different wallets`);
    names.set(key.toLowerCase(), name);
  }
  if (
    e.X402_ENFORCE &&
    mainnet &&
    !e.X402_FACILITATOR_PRIVATE_KEY &&
    new URL(e.X402_FACILITATOR_URL).hostname.endsWith("x402.org")
  ) {
    fail(
      "the public x402.org facilitator does not support Base Mainnet. " +
        "Set X402_FACILITATOR_PRIVATE_KEY or another X402_FACILITATOR_URL",
    );
  }

  return {
    production,
    host: e.HOST,
    port: e.PORT,
    publicUrl: e.PUBLIC_API_URL,
    webUrl: e.WEB_PUBLIC_URL ?? (production ? undefined : "http://localhost:3000"),
    databaseUrl: e.DATABASE_URL,
    apiSecret: e.CLACK_API_SECRET,
    agentKey: e.CLACK_AGENT_KEY,
    chainId: mainnet ? 8453 : 84532,
    rpcUrl: mainnet ? e.BASE_RPC_URL : e.BASE_SEPOLIA_RPC_URL,
    explorerUrl: mainnet ? "https://basescan.org" : "https://sepolia.basescan.org",
    usdc: mainnet ? e.USDC_ADDRESS : e.USDC_SEPOLIA_ADDRESS,
    /** EIP-712 domain of USDC, which payers sign over. Differs per network. */
    usdcDomain: { name: mainnet ? "USD Coin" : "USDC", version: "2" },
    quoter: getAddress(
      mainnet
        ? "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a"
        : "0xC5290058841028F1614F3A6F0F5816cAd0df5E27",
    ),
    swapTokens: [
      { symbol: "NVDAc" as const, address: e.NVDAC_ADDRESS, poolFee: e.NVDAC_POOL_FEE },
      { symbol: "ANTc" as const, address: e.ANTC_ADDRESS, poolFee: e.ANTC_POOL_FEE },
    ],
    protocolToken: e.PROTOCOL_TOKEN_ADDRESS,
    agentRegistry:
      e.ERC8004_REGISTRY_ADDRESS ??
      getAddress(
        mainnet
          ? "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432"
          : "0x8004A818BFB912233c491871b3d84c89A494BD9e",
      ),
    enforcePayment: e.X402_ENFORCE,
    /** The treasury. Receives all rent and forwards the margin to the router. */
    payTo,
    treasuryKey: e.TREASURY_PRIVATE_KEY,
    marginBps: e.PROTOCOL_MARGIN_BPS,
    marginForwardMinMicros: e.MARGIN_FORWARD_MIN_USD,
    burnRouter: e.FEE_BURN_ROUTER_ADDRESS,
    burnStartBlock: e.FEE_BURN_ROUTER_START_BLOCK,
    /** Set together to publish bindings, receipts and heartbeats on Base. */
    billingRegistry: e.BILLING_REGISTRY_ADDRESS,
    registryKey: e.REGISTRY_OPERATOR_PRIVATE_KEY,
    registryHeartbeatMs: e.REGISTRY_HEARTBEAT_MINUTES * 60_000,
    facilitatorUrl: e.X402_FACILITATOR_URL,
    facilitatorApiKey: e.X402_FACILITATOR_API_KEY,
    facilitatorKey: e.X402_FACILITATOR_PRIVATE_KEY,
    hourlyUsdMicros: e.DESKTOP_HOURLY_USD,
    baseMaxDesktops: e.BASE_MAX_DESKTOPS,
    tiers: [...(e.CLACK_DISCOUNT_TIERS ?? DEFAULT_TIERS)].sort((a, b) => a.minTokens - b.minTokens),
    maxActiveDesktops: e.MAX_ACTIVE_DESKTOPS,
    maxSnapshots: e.MAX_SNAPSHOTS_PER_DESKTOP,
    archiveAfterMs: e.LEASE_ARCHIVE_AFTER_HOURS * 3_600_000,
    sweepMs: e.LEASE_SWEEP_SECONDS * 1000,
    heartbeatKey:
      e.HEARTBEAT_SIGNER_PRIVATE_KEY ??
      (`0x${createHmac("sha256", e.CLACK_API_SECRET).update("clack/heartbeat-signer").digest("hex")}` as Hex),
    rateLimitPerMinute: e.RATE_LIMIT_PER_MINUTE,
    trustProxy: e.TRUST_PROXY,
    webhookAllowPrivate: e.WEBHOOK_ALLOW_PRIVATE,
  };
}
