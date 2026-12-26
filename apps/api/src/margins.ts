import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Address, Hex } from "viem";
import { lower } from "./chain.ts";
import type { ApiConfig } from "./config.ts";
import type { Database } from "./db/client.ts";
import { marginForwards, payments } from "./db/schema.ts";
import type { TreasuryWallet } from "./treasury.ts";

const BATCH = 500;
const WAIT_MS = 30_000;

/** The protocol's share of a payment, rounded down. The rest covers hosting. */
export const marginOf = (amount: bigint, marginBps: number) => (amount * BigInt(marginBps)) / 10_000n;

/** Confirmed payments into this treasury whose margin is still to be forwarded. */
export const marginDue = (config: Pick<ApiConfig, "chainId" | "payTo">) =>
  and(
    eq(payments.status, "settled"),
    isNotNull(payments.blockNumber),
    eq(payments.chainId, config.chainId),
    eq(payments.payTo, config.payTo ? lower(config.payTo) : ""),
    gt(payments.marginAmount, "0"),
    isNull(payments.marginForwardId),
  );

/**
 * Moves the protocol margin from the treasury to FeeBurnRouter in batches.
 *
 * A signed transaction is stored together with the payments it covers before it
 * is sent. After a crash the same transaction is sent again, which Base executes
 * at most once, so no margin is forwarded twice.
 */
export class MarginService {
  readonly #config: Pick<ApiConfig, "chainId" | "payTo" | "burnRouter" | "marginForwardMinMicros">;
  readonly #db: Database;
  readonly #wallet: TreasuryWallet | undefined;

  constructor(options: {
    config: Pick<ApiConfig, "chainId" | "payTo" | "burnRouter" | "marginForwardMinMicros">;
    db: Database;
    /** Without one, margins are only recorded as due. */
    wallet?: TreasuryWallet | undefined;
  }) {
    this.#config = options.config;
    this.#db = options.db;
    this.#wallet = options.wallet;
  }

  /** Finishes a forward in progress, then starts new ones. Runs one at a time. */
  async forward(): Promise<void> {
    const wallet = this.#wallet;
    if (!wallet || !this.#config.burnRouter) return;
    const open = await this.#db.select().from(marginForwards).where(eq(marginForwards.status, "sent"));
    for (const row of open) if (!(await this.#finish(wallet, row))) return;

    const tokens = await this.#db
      .selectDistinct({ address: payments.tokenAddress })
      .from(payments)
      .where(marginDue(this.#config));
    for (const { address } of tokens) {
      const row = await this.#start(wallet, address as Address);
      if (row && !(await this.#finish(wallet, row, WAIT_MS))) return;
    }
  }

  async #start(wallet: TreasuryWallet, token: Address) {
    const due = await this.#db
      .select({
        id: payments.id,
        margin: payments.marginAmount,
        amount: payments.amount,
        usdMicros: payments.usdMicros,
        symbol: payments.tokenSymbol,
        decimals: payments.tokenDecimals,
      })
      .from(payments)
      .where(and(marginDue(this.#config), eq(payments.tokenAddress, token)))
      .orderBy(asc(payments.settledAt))
      .limit(BATCH);
    const first = due[0];
    if (!first) return undefined;
    // Small amounts wait, so that gas does not eat them.
    const micros = due.reduce((n, p) => n + (p.usdMicros * Number(p.margin)) / Number(p.amount), 0);
    if (Math.round(micros) < this.#config.marginForwardMinMicros && due.length < BATCH) return undefined;

    const amount = due.reduce((n, p) => n + BigInt(p.margin), 0n);
    const signed = await wallet.signForward(token, amount);
    return this.#db.transaction(async (tx) => {
      const [row] = await tx
        .insert(marginForwards)
        .values({
          chainId: this.#config.chainId,
          tokenSymbol: first.symbol,
          tokenAddress: token,
          tokenDecimals: first.decimals,
          amount: amount.toString(),
          router: lower(this.#config.burnRouter as Address),
          status: "sent",
          txHash: signed.hash,
          nonce: signed.nonce,
          rawTransaction: signed.raw,
        })
        .returning();
      if (!row) throw new Error("Margin forward was not stored");
      const ids = due.map((p) => p.id);
      const claimed = await tx
        .update(payments)
        .set({ marginForwardId: row.id })
        .where(and(inArray(payments.id, ids), isNull(payments.marginForwardId)))
        .returning({ id: payments.id });
      if (claimed.length !== ids.length) throw new Error("Margins changed while forwarding");
      return row;
    });
  }

  /** Returns false while the transaction is still undecided. */
  async #finish(wallet: TreasuryWallet, row: typeof marginForwards.$inferSelect, waitMs = 0): Promise<boolean> {
    const forward = { hash: row.txHash as Hex, nonce: row.nonce };
    let status = waitMs > 0 ? "pending" : await wallet.status(forward);
    if (status === "pending") {
      // Nodes refuse a transaction they already know, which is fine.
      await wallet.send(row.rawTransaction as Hex).catch((error: unknown) => {
        console.warn(`margin forward ${row.txHash}: ${(error as Error).message.split("\n")[0]}`);
      });
      status = await wallet.status(forward, waitMs);
    }
    if (status === "pending") return false;
    await this.#db.transaction(async (tx) => {
      await tx
        .update(marginForwards)
        .set({ status, confirmedAt: status === "confirmed" ? new Date() : null })
        .where(eq(marginForwards.id, row.id));
      if (status !== "confirmed") {
        // No money moved, so these margins are due again.
        await tx.update(payments).set({ marginForwardId: null }).where(eq(payments.marginForwardId, row.id));
      }
    });
    if (status !== "confirmed") throw new Error(`Margin forward ${row.txHash} was ${status}`);
    return true;
  }
}

export const sumAsText = (column: typeof payments.marginAmount | typeof marginForwards.amount) =>
  sql<string>`coalesce(sum(${column}), 0)::text`;
