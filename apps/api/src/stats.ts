import { and, count, desc, eq, gt, gte, isNotNull, isNull, sql, sum } from "drizzle-orm";
import { formatUnits } from "viem";
import type { Chain } from "./chain.ts";
import type { ApiConfig } from "./config.ts";
import type { Database } from "./db/client.ts";
import { burns, chainCursors, desktops, marginForwards, payments, registryRecords } from "./db/schema.ts";
import { lower } from "./chain.ts";
import { desktopIdHash } from "./liveness.ts";
import { marginDue, sumAsText } from "./margins.ts";
import { usd } from "./pricing.ts";

/** Public RPCs cap how many blocks one log query may span. */
const BLOCK_RANGE = 2000;
const RANGES_PER_RUN = 20;
const CONFIRMATIONS = 10;
const HOUR_MS = 3_600_000;
const HOURS = 24;

/** Totals per token. Tokens nobody has paid with yet show 0. */
function byToken(rows: { symbol: string; decimals: number; amount: string | null }[]) {
  const totals: Record<string, string> = { USDC: "0", NVDAc: "0", ANTc: "0" };
  for (const { symbol, decimals, amount } of rows) totals[symbol] = formatUnits(BigInt(amount ?? 0), decimals);
  return totals;
}

/** Public numbers, read only from Postgres and Base. Zero means zero. */
export class StatsService {
  readonly #config: ApiConfig;
  readonly #db: Database;
  readonly #chain: Chain;

  constructor(options: { config: ApiConfig; db: Database; chain: Chain }) {
    this.#config = options.config;
    this.#db = options.db;
    this.#chain = options.chain;
  }

  /** Revenue counts a payment only once its transfer was seen on Base. */
  get #confirmed() {
    return and(
      eq(payments.status, "settled"),
      eq(payments.chainId, this.#config.chainId),
      isNotNull(payments.blockNumber),
    );
  }

  /** Records in the configured registry that Base accepted. */
  get #registered() {
    const { chainId, billingRegistry } = this.#config;
    return and(
      eq(registryRecords.chainId, chainId),
      eq(registryRecords.registry, billingRegistry ? lower(billingRegistry) : ""),
      isNull(registryRecords.error),
    );
  }

  /** Confirmed revenue in each of the last 24 clock hours (UTC), oldest first. */
  async #hourly() {
    const first = Math.floor(Date.now() / HOUR_MS) - HOURS + 1;
    const hour = sql<number>`floor(extract(epoch from ${payments.settledAt}) / 3600)`.mapWith(Number);
    const rows = await this.#db
      .select({ hour, micros: sum(payments.usdMicros), n: count() })
      .from(payments)
      .where(and(this.#confirmed, gte(payments.settledAt, new Date(first * HOUR_MS))))
      .groupBy(sql`1`);
    const found = new Map(rows.map((row) => [row.hour, row]));
    return Array.from({ length: HOURS }, (_, i) => {
      const row = found.get(first + i);
      return {
        hour: new Date((first + i) * HOUR_MS).toISOString(),
        usd: usd(Number(row?.micros ?? 0)),
        payments: row?.n ?? 0,
      };
    });
  }

  async stats() {
    const { chainId, protocolToken, marginBps, burnRouter, billingRegistry } = this.#config;
    const [active, billed, revenue, burned, forwarded, due, records, hourly] = await Promise.all([
      this.#db
        .select({ n: count() })
        .from(desktops)
        .where(and(eq(desktops.status, "running"), gt(desktops.leaseExpiresAt, new Date()))),
      this.#db
        .select({ hours: sum(payments.hours), micros: sum(payments.usdMicros), n: count() })
        .from(payments)
        .where(this.#confirmed),
      this.#db
        .select({
          symbol: payments.tokenSymbol,
          decimals: payments.tokenDecimals,
          amount: sum(payments.amount),
        })
        .from(payments)
        .where(this.#confirmed)
        .groupBy(payments.tokenSymbol, payments.tokenDecimals),
      this.#db
        .select({ amount: sum(burns.amount), n: count() })
        .from(burns)
        .where(eq(burns.chainId, chainId)),
      this.#db
        .select({
          symbol: marginForwards.tokenSymbol,
          decimals: marginForwards.tokenDecimals,
          amount: sumAsText(marginForwards.amount),
        })
        .from(marginForwards)
        .where(and(eq(marginForwards.chainId, chainId), eq(marginForwards.status, "confirmed")))
        .groupBy(marginForwards.tokenSymbol, marginForwards.tokenDecimals),
      this.#db
        .select({
          symbol: payments.tokenSymbol,
          decimals: payments.tokenDecimals,
          amount: sumAsText(payments.marginAmount),
        })
        .from(payments)
        .where(marginDue(this.#config))
        .groupBy(payments.tokenSymbol, payments.tokenDecimals),
      this.#db
        .select({ kind: registryRecords.kind, n: count() })
        .from(registryRecords)
        .where(this.#registered)
        .groupBy(registryRecords.kind),
      this.#hourly(),
    ]);
    const burnedUnits = BigInt(burned[0]?.amount ?? 0);
    const decimals = burnedUnits && protocolToken ? await this.#chain.tokenDecimals(protocolToken) : 0;
    return {
      chainId,
      activeDesktops: active[0]?.n ?? 0,
      totalBilledHours: Number(billed[0]?.hours ?? 0),
      totalPayments: billed[0]?.n ?? 0,
      revenue: { usd: usd(Number(billed[0]?.micros ?? 0)), byToken: byToken(revenue), hourly },
      /** Share of the rent that goes from the treasury to FeeBurnRouter. */
      protocolMargin: {
        percent: marginBps / 100,
        router: burnRouter ?? null,
        forwarded: byToken(forwarded),
        due: byToken(due),
      },
      /** Null unless this deployment writes to DesktopBillingRegistry. */
      registry: billingRegistry
        ? {
            address: billingRegistry,
            bindings: records.find((r) => r.kind === "binding")?.n ?? 0,
            receipts: records.find((r) => r.kind === "receipt")?.n ?? 0,
            agentsWithHeartbeat: records.find((r) => r.kind === "heartbeat")?.n ?? 0,
          }
        : null,
      burn: {
        token: "$CLACK",
        tokenAddress: protocolToken ?? null,
        totalBurned: formatUnits(burnedUnits, decimals),
        burnTransactions: burned[0]?.n ?? 0,
      },
      updatedAt: new Date().toISOString(),
    };
  }

  async receipts(limit: number) {
    const { chainId, explorerUrl, protocolToken } = this.#config;
    const link = (hash: string) => `${explorerUrl}/tx/${hash}`;
    const [rentals, burnRows, forwards, records] = await Promise.all([
      this.#db.select().from(payments).where(this.#confirmed).orderBy(desc(payments.settledAt)).limit(limit),
      this.#db
        .select()
        .from(burns)
        .where(eq(burns.chainId, chainId))
        .orderBy(desc(burns.blockNumber), desc(burns.logIndex))
        .limit(limit),
      this.#db
        .select()
        .from(marginForwards)
        .where(and(eq(marginForwards.chainId, chainId), eq(marginForwards.status, "confirmed")))
        .orderBy(desc(marginForwards.confirmedAt))
        .limit(limit),
      this.#db
        .select()
        .from(registryRecords)
        .where(and(this.#registered, isNotNull(registryRecords.txHash)))
        .orderBy(desc(registryRecords.recordedAt))
        .limit(limit),
    ]);
    const decimals = burnRows.length && protocolToken ? await this.#chain.tokenDecimals(protocolToken) : 0;
    return {
      chainId,
      rentals: rentals.map((p) => ({
        kind: p.kind,
        payer: p.payer,
        token: p.tokenSymbol,
        amount: formatUnits(BigInt(p.amount), p.tokenDecimals),
        usd: usd(p.usdMicros),
        hours: p.hours,
        txHash: p.txHash as string,
        blockNumber: p.blockNumber as number,
        explorerUrl: link(p.txHash as string),
        settledAt: (p.settledAt as Date).toISOString(),
      })),
      marginForwards: forwards.map((f) => ({
        token: f.tokenSymbol,
        amount: formatUnits(BigInt(f.amount), f.tokenDecimals),
        router: f.router,
        txHash: f.txHash,
        explorerUrl: link(f.txHash),
        confirmedAt: (f.confirmedAt as Date).toISOString(),
      })),
      registryRecords: records.map((r) => ({
        kind: r.kind,
        /** Hashed desktop id, payment transaction or ERC-8004 agent id. */
        subject: r.kind === "binding" ? desktopIdHash(r.key) : r.key,
        txHash: r.txHash as string,
        explorerUrl: link(r.txHash as string),
        recordedAt: r.recordedAt.toISOString(),
      })),
      burns: burnRows.map((b) => ({
        amount: formatUnits(BigInt(b.amount), decimals),
        txHash: b.txHash,
        blockNumber: b.blockNumber,
        explorerUrl: link(b.txHash),
      })),
    };
  }

  /** Copies the router's $CLACK burn transfers from Base into Postgres. */
  async indexBurns(): Promise<void> {
    const { burnRouter, protocolToken, chainId, burnStartBlock } = this.#config;
    if (!burnRouter || !protocolToken) return;
    const name = `burns:${chainId}:${burnRouter}:${protocolToken}`;
    const [cursor] = await this.#db.select().from(chainCursors).where(eq(chainCursors.name, name));
    let from = cursor?.nextBlock ?? burnStartBlock;
    const head = (await this.#chain.blockNumber()) - CONFIRMATIONS;
    for (let i = 0; i < RANGES_PER_RUN && from <= head; i++) {
      const to = Math.min(from + BLOCK_RANGE - 1, head);
      const logs = await this.#chain.burnLogs(protocolToken, burnRouter, from, to);
      const nextBlock = to + 1;
      await this.#db.transaction(async (tx) => {
        if (logs.length > 0) {
          const rows = logs.map((log) => ({ ...log, chainId, amount: log.amount.toString() }));
          await tx.insert(burns).values(rows).onConflictDoNothing();
        }
        await tx
          .insert(chainCursors)
          .values({ name, nextBlock })
          .onConflictDoUpdate({ target: chainCursors.name, set: { nextBlock: sql`excluded.next_block` } });
      });
      from = nextBlock;
    }
  }
}
