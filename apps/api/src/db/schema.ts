import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const time = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => time("created_at").notNull().defaultNow();

export const desktopStatus = pgEnum("desktop_status", [
  "provisioning",
  "running",
  "suspended", // Lease expired; /data is intact on the host.
  "archived", // Moved into an encrypted snapshot; renewing restores it.
  "deleted",
  "failed", // Never became usable and was never charged.
]);
export const controlMode = pgEnum("control_mode", ["AGENT_CONTROL", "HUMAN_CONTROL"]);

/** Wallet addresses are stored in lower case. */
export const desktops = pgTable(
  "desktops",
  {
    id: text("id").primaryKey(),
    ownerWallet: text("owner_wallet").notNull(),
    /** uint256 as decimal text. Ownership is checked onchain at creation. */
    erc8004AgentId: text("erc8004_agent_id"),
    status: desktopStatus("status").notNull(),
    leaseExpiresAt: time("lease_expires_at"),
    controlMode: controlMode("control_mode").notNull().default("AGENT_CONTROL"),
    controlReason: text("control_reason"),
    controlChangedAt: time("control_changed_at"),
    /** Snapshot that holds /data while the desktop is archived. */
    archiveSnapshotId: text("archive_snapshot_id"),
    webhookUrl: text("webhook_url"),
    createdAt: createdAt(),
  },
  (t) => [
    index("desktops_owner_idx").on(t.ownerWallet),
    index("desktops_agent_idx").on(t.erc8004AgentId),
    index("desktops_status_idx").on(t.status, t.leaseExpiresAt),
  ],
);

export const paymentStatus = pgEnum("payment_status", [
  "verified", // Signature checked, not yet submitted.
  "settling",
  "settled",
  "failed",
  "canceled", // The desktop could not be delivered, so it was never submitted.
  "unknown", // The facilitator did not answer; needs manual reconciliation.
]);

/** Protocol margin sent from the treasury to FeeBurnRouter. */
export const marginForwards = pgTable("margin_forwards", {
  id: uuid("id").primaryKey().defaultRandom(),
  chainId: integer("chain_id").notNull(),
  tokenSymbol: text("token_symbol").notNull(),
  tokenAddress: text("token_address").notNull(),
  tokenDecimals: integer("token_decimals").notNull(),
  /** Atomic units. */
  amount: numeric("amount", { precision: 78, scale: 0 }).notNull(),
  router: text("router").notNull(),
  /** Only `confirmed` moved money. `replaced` lost its nonce to another transaction. */
  status: text("status", { enum: ["sent", "confirmed", "reverted", "replaced"] }).notNull(),
  txHash: text("tx_hash").notNull().unique(),
  nonce: integer("nonce").notNull(),
  /** Kept so that a retry sends the very same transaction. */
  rawTransaction: text("raw_transaction").notNull(),
  createdAt: createdAt(),
  confirmedAt: time("confirmed_at"),
});

/** Every x402 payment. Only `settled` rows count as revenue. */
export const payments = pgTable(
  "payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind", { enum: ["create", "renew"] }).notNull(),
    desktopId: text("desktop_id").references(() => desktops.id),
    payer: text("payer").notNull(),
    chainId: integer("chain_id").notNull(),
    tokenSymbol: text("token_symbol").notNull(),
    tokenAddress: text("token_address").notNull(),
    tokenDecimals: integer("token_decimals").notNull(),
    /** Atomic units. */
    amount: numeric("amount", { precision: 78, scale: 0 }).notNull(),
    /** Price in millionths of a US dollar. */
    usdMicros: bigint("usd_micros", { mode: "number" }).notNull(),
    discountBps: integer("discount_bps").notNull(),
    hours: integer("hours").notNull(),
    payTo: text("pay_to").notNull(),
    /** Part of `amount` owed to FeeBurnRouter, fixed when the payment is made. */
    marginAmount: numeric("margin_amount", { precision: 78, scale: 0 }).notNull().default("0"),
    /** The forward that covers the margin. Null while it is due. */
    marginForwardId: uuid("margin_forward_id").references(() => marginForwards.id),
    /** Identifies the signed authorization, so it can only be used once. */
    authorizationId: text("authorization_id").notNull(),
    status: paymentStatus("status").notNull(),
    txHash: text("tx_hash"),
    /** Set once the token transfer has been seen in a Base receipt. */
    blockNumber: bigint("block_number", { mode: "number" }),
    error: text("error"),
    createdAt: createdAt(),
    settledAt: time("settled_at"),
  },
  (t) => [
    uniqueIndex("payments_authorization_idx").on(t.authorizationId),
    uniqueIndex("payments_tx_idx").on(t.chainId, t.txHash),
    index("payments_status_idx").on(t.status, t.settledAt),
    index("payments_margin_idx").on(t.marginForwardId),
  ],
);

export const snapshots = pgTable(
  "snapshots",
  {
    id: text("id").primaryKey(),
    desktopId: text("desktop_id")
      .notNull()
      .references(() => desktops.id),
    ownerWallet: text("owner_wallet").notNull(),
    version: integer("version").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    /** `safety` is taken before a restore, `archive` when a desktop is retired. */
    kind: text("kind", { enum: ["manual", "safety", "archive"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("snapshots_desktop_idx").on(t.desktopId)],
);

/** Signed ERC-8004 liveness receipts. */
export const heartbeats = pgTable(
  "heartbeats",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    erc8004AgentId: text("erc8004_agent_id").notNull(),
    desktopId: text("desktop_id")
      .notNull()
      .references(() => desktops.id),
    alive: boolean("alive").notNull(),
    latencyMs: integer("latency_ms"),
    signature: text("signature").notNull(),
    checkedAt: time("checked_at").notNull(),
  },
  (t) => [index("heartbeats_agent_idx").on(t.erc8004AgentId, t.checkedAt)],
);

/** What was written to DesktopBillingRegistry. One history per deployment. */
export const registryRecords = pgTable(
  "registry_records",
  {
    chainId: integer("chain_id").notNull(),
    registry: text("registry").notNull(),
    kind: text("kind", { enum: ["binding", "receipt", "heartbeat"] }).notNull(),
    /** Desktop id, payment transaction or, for the latest heartbeat, agent id. */
    key: text("key").notNull(),
    /** Null if it was found onchain after a crash, or refused. */
    txHash: text("tx_hash"),
    /** Why the contract refused it. */
    error: text("error"),
    recordedAt: time("recorded_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.registry, t.kind, t.key] })],
);

/** Desktop events. Doubles as the webhook outbox. */
export const events = pgTable(
  "events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    desktopId: text("desktop_id")
      .notNull()
      .references(() => desktops.id),
    type: text("type").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
    /** When the webhook is next due. Null when there is nothing left to send. */
    deliverAt: time("deliver_at"),
    attempts: integer("attempts").notNull().default(0),
    deliveredAt: time("delivered_at"),
  },
  (t) => [
    index("events_desktop_idx").on(t.desktopId, t.id),
    index("events_due_idx")
      .on(t.deliverAt)
      .where(sql`${t.deliverAt} is not null`),
  ],
);

/** Wallet login challenges. Deleted on use. */
export const authNonces = pgTable("auth_nonces", {
  nonce: text("nonce").primaryKey(),
  expiresAt: time("expires_at").notNull(),
});

/** $CLACK burned by the FeeBurnRouter, indexed from Transfer logs on Base. */
export const burns = pgTable(
  "burns",
  {
    chainId: integer("chain_id").notNull(),
    txHash: text("tx_hash").notNull(),
    logIndex: integer("log_index").notNull(),
    blockNumber: bigint("block_number", { mode: "number" }).notNull(),
    amount: numeric("amount", { precision: 78, scale: 0 }).notNull(),
  },
  (t) => [uniqueIndex("burns_log_idx").on(t.chainId, t.txHash, t.logIndex)],
);

/** How far each onchain indexer has read. */
export const chainCursors = pgTable("chain_cursors", {
  name: text("name").primaryKey(),
  nextBlock: bigint("next_block", { mode: "number" }).notNull(),
});
