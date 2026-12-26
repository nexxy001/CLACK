import type { RuntimeDriver } from "@clack/desktop-runtime";
import { and, count, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { keccak256, toBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { ApiConfig } from "./config.ts";
import type { Database } from "./db/client.ts";
import { desktops, heartbeats } from "./db/schema.ts";
import { leaseActive, type Desktop } from "./desktops.ts";
import { notFound } from "./errors.ts";

/** A public endpoint must not let callers trigger unlimited probes. */
const CACHE_MS = 10_000;

export const HEARTBEAT_TYPES = {
  Heartbeat: [
    { name: "erc8004AgentId", type: "uint256" },
    { name: "desktopId", type: "bytes32" },
    { name: "timestamp", type: "uint64" },
    { name: "alive", type: "bool" },
  ],
} as const;

export const desktopIdHash = (desktopId: string): Hex => keccak256(toBytes(desktopId));

/** Probes an agent's desktop and signs the result as EIP-712 typed data. */
export class LivenessService {
  readonly #config: Pick<ApiConfig, "chainId">;
  readonly #db: Database;
  readonly #driver: Pick<RuntimeDriver, "control">;
  readonly #account: ReturnType<typeof privateKeyToAccount>;
  readonly #recent = new Map<string, { expires: number; receipt: ReturnType<LivenessService["probe"]> }>();

  constructor(options: {
    config: Pick<ApiConfig, "chainId" | "heartbeatKey">;
    db: Database;
    driver: Pick<RuntimeDriver, "control">;
  }) {
    this.#config = options.config;
    this.#db = options.db;
    this.#driver = options.driver;
    this.#account = privateKeyToAccount(options.config.heartbeatKey);
  }

  get signer() {
    return this.#account.address;
  }

  /** The latest receipt, at most a few seconds old. */
  async receipt(erc8004AgentId: string) {
    const cached = this.#recent.get(erc8004AgentId);
    if (cached && cached.expires > Date.now()) return cached.receipt;
    for (const [id, entry] of this.#recent) {
      if (entry.expires <= Date.now()) this.#recent.delete(id);
    }
    const receipt = this.probe(erc8004AgentId);
    this.#recent.set(erc8004AgentId, { expires: Date.now() + CACHE_MS, receipt });
    receipt.catch(() => this.#recent.delete(erc8004AgentId));
    return receipt;
  }

  /** Agents checked in the last day with their newest heartbeat, newest first. */
  async feed(limit: number) {
    const day = gte(heartbeats.checkedAt, new Date(Date.now() - 86_400_000));
    const latest = this.#db
      .selectDistinctOn([heartbeats.erc8004AgentId])
      .from(heartbeats)
      .where(day)
      .orderBy(heartbeats.erc8004AgentId, desc(heartbeats.checkedAt))
      .as("latest");
    const rows = await this.#db.select().from(latest).orderBy(desc(latest.checkedAt)).limit(limit);
    return {
      agents: await Promise.all(
        rows.map(async (row) => ({
          erc8004AgentId: row.erc8004AgentId,
          alive: row.alive,
          latencyMs: row.latencyMs,
          checkedAt: row.checkedAt.toISOString(),
          uptime24h: await this.#uptime(row.erc8004AgentId),
        })),
      ),
    };
  }

  async probe(erc8004AgentId: string) {
    const rows = await this.#db
      .select()
      .from(desktops)
      .where(
        and(
          eq(desktops.erc8004AgentId, erc8004AgentId),
          inArray(desktops.status, ["running", "suspended", "archived"]),
        ),
      )
      .orderBy(desc(desktops.createdAt));
    const desktop = rows.find((r) => r.status === "running" && leaseActive(r)) ?? rows[0];
    if (!desktop) throw notFound("Desktop for this ERC-8004 agent");

    const started = Date.now();
    const alive = await this.#isAlive(desktop);
    const latencyMs = alive ? Date.now() - started : null;
    const timestamp = Math.floor(Date.now() / 1000);
    const domain = { name: "CLACK Heartbeat", version: "1", chainId: this.#config.chainId };
    const message = {
      erc8004AgentId: BigInt(erc8004AgentId),
      desktopId: desktopIdHash(desktop.id),
      timestamp: BigInt(timestamp),
      alive,
    };
    const signature = await this.#account.signTypedData({
      domain,
      types: HEARTBEAT_TYPES,
      primaryType: "Heartbeat",
      message,
    });
    await this.#db.insert(heartbeats).values({
      erc8004AgentId,
      desktopId: desktop.id,
      alive,
      latencyMs,
      signature,
      checkedAt: new Date(timestamp * 1000),
    });
    return {
      erc8004AgentId,
      alive,
      status: desktop.status,
      latencyMs,
      checkedAt: new Date(timestamp * 1000).toISOString(),
      uptime24h: await this.#uptime(erc8004AgentId),
      receipt: {
        signer: this.#account.address,
        signature,
        domain,
        types: HEARTBEAT_TYPES,
        primaryType: "Heartbeat" as const,
        message: { erc8004AgentId, desktopId: message.desktopId, timestamp: String(timestamp), alive },
      },
    };
  }

  /** Records a heartbeat for every agent with a running desktop. */
  async heartbeatAll(): Promise<void> {
    const rows = await this.#db
      .selectDistinct({ id: desktops.erc8004AgentId })
      .from(desktops)
      .where(and(isNotNull(desktops.erc8004AgentId), eq(desktops.status, "running")));
    for (const { id } of rows) if (id) await this.probe(id);
  }

  async #isAlive(desktop: Desktop): Promise<boolean> {
    if (desktop.status !== "running" || !leaseActive(desktop)) return false;
    try {
      const health = await (await this.#driver.control(desktop.id)).health(3000);
      return health.ok;
    } catch {
      return false;
    }
  }

  /** Share of the last day's probes that found the desktop alive. */
  async #uptime(erc8004AgentId: string) {
    const [row] = await this.#db
      .select({ checks: count(), alive: sql<number>`count(*) filter (where ${heartbeats.alive})`.mapWith(Number) })
      .from(heartbeats)
      .where(
        and(
          eq(heartbeats.erc8004AgentId, erc8004AgentId),
          gte(heartbeats.checkedAt, new Date(Date.now() - 86_400_000)),
        ),
      );
    const checks = row?.checks ?? 0;
    return { checks, ratio: checks ? Number(((row?.alive ?? 0) / checks).toFixed(4)) : 0 };
  }
}
