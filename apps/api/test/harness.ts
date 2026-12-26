import { randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { RuntimeError, type RuntimeDriver, type SnapshotInfo } from "@clack/desktop-runtime";
import type { SettleResponse } from "@x402/core/types";
import { is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach } from "vitest";
import type { BurnLog, Chain, TransferCheck, TransferQuery } from "../src/chain.ts";
import { loadApiConfig } from "../src/config.ts";
import { migrationsFolder, type Database } from "../src/db/client.ts";
import * as schema from "../src/db/schema.ts";
import type { Facilitator } from "../src/facilitator.ts";
import type { ForwardStatus, TreasuryWallet } from "../src/treasury.ts";
import { buildApp } from "../src/http/app.ts";
import type { BillingRegistry, HeartbeatRecord, ReceiptRecord, RegistryResult } from "../src/registry.ts";
import { createServices } from "../src/services.ts";

export const TREASURY = "0x00000000000000000000000000000000000000aA";
export const ROUTER = "0x00000000000000000000000000000000000000bB";
export const CLACK = "0x00000000000000000000000000000000000000cC";
export const NVDAC = "0x00000000000000000000000000000000000000dd";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

let shared: Promise<Database> | undefined;
/** A real, migrated Postgres. One per test file, emptied for every test. */
export async function createTestDatabase(): Promise<Database> {
  shared ??= (async () => {
    const db = drizzle(new PGlite(), { schema });
    await migrate(db, { migrationsFolder });
    return db as unknown as Database;
  })();
  const db = await shared;
  const tables = Object.values(schema).filter((value) => is(value, PgTable));
  await db.execute(sql`truncate ${sql.join(tables, sql`, `)} restart identity cascade`);
  return db;
}

/** Keeps desktops and "files" in memory. `data` survives a stop, as on disk. */
export class FakeDriver {
  readonly running = new Set<string>();
  readonly data = new Map<string, string>();
  readonly snapshots = new Map<string, { data: string; info: SnapshotInfo }>();
  readonly calls: string[] = [];
  vnc = { url: "ws://127.0.0.1:1", password: "password" };
  failCreate = false;
  failStart = false;
  healthy = true;
  /** Lets a test hold a GUI action open. */
  onAction: (name: string) => Promise<void> = async () => {};

  async createDesktop(o: { desktopId: string; snapshotId?: string }) {
    if (this.failCreate) throw new Error("docker is down");
    this.data.set(o.desktopId, o.snapshotId ? this.#snapshot(o.snapshotId).data : "fresh");
    this.running.add(o.desktopId);
  }
  async getDesktop(id: string) {
    return { state: this.running.has(id) ? "running" : "stopped" };
  }
  async startDesktop(id: string) {
    if (this.failStart) throw new Error("docker is down");
    if (!this.data.has(id)) throw new RuntimeError("not_found", "no such desktop");
    this.running.add(id);
  }
  async stopDesktop(id: string) {
    this.calls.push(`stop:${id}`);
    this.running.delete(id);
  }
  async destroyDesktop(id: string) {
    this.running.delete(id);
    this.data.delete(id);
  }
  async createSnapshot(id: string, scope: { ownerId: string }) {
    const info: SnapshotInfo = {
      snapshotId: `snap-${randomBytes(16).toString("hex")}`,
      desktopId: id,
      ownerId: scope.ownerId,
      version: this.snapshots.size + 1,
      createdAt: new Date().toISOString(),
      sizeBytes: 100,
    };
    this.snapshots.set(info.snapshotId, { data: this.data.get(id) ?? "", info });
    return info;
  }
  async archiveDesktop(id: string, scope: { ownerId: string }) {
    const info = await this.createSnapshot(id, scope);
    await this.destroyDesktop(id);
    return info;
  }
  async restoreSnapshot(o: { desktopId: string; snapshotId: string; scope: { ownerId: string } }) {
    const safetySnapshot = await this.createSnapshot(o.desktopId, o.scope);
    this.data.set(o.desktopId, this.#snapshot(o.snapshotId).data);
    return { safetySnapshot };
  }
  async deleteSnapshot(id: string) {
    this.snapshots.delete(id);
  }
  #snapshot(id: string) {
    const snapshot = this.snapshots.get(id);
    if (!snapshot) throw new RuntimeError("not_found", "no such snapshot");
    return snapshot;
  }
  async vncEndpoint() {
    return this.vnc;
  }
  async control(id: string) {
    if (!this.running.has(id)) throw new RuntimeError("not_running", "not running");
    const act = (name: string) => async () => {
      this.calls.push(`${name}:start`);
      await this.onAction(name);
      this.calls.push(`${name}:end`);
      return { ok: true };
    };
    return {
      click: act("click"),
      type: act("type"),
      key: act("key"),
      scroll: act("scroll"),
      shell: async ({ command }: { command: string }) => ({
        exitCode: 0, stdout: command, stderr: "", timedOut: false, truncated: false,
      }),
      screenshot: async () => ({
        format: "png", mimeType: "image/png", width: 1280, height: 800, data: "aGk=",
      }),
      health: async () => ({ ok: this.healthy, display: true, storage: true, chromium: true }),
    };
  }
}

export class FakeChain implements Chain {
  readonly balances = new Map<string, bigint>();
  readonly agents = new Map<bigint, Address>();
  balanceReads = 0;
  down = false;
  /** Tokens per dollar for swap quotes, or undefined when there is no pool. */
  tokensPerUsd: bigint | undefined = 10n ** 16n;
  transfer: TransferCheck = { status: "confirmed", blockNumber: 123 };
  readonly checked: TransferQuery[] = [];
  burns: BurnLog[] = [];
  head = 5000;

  #read<T>(value: T): Promise<T> {
    return this.down ? Promise.reject(new Error("rpc down")) : Promise.resolve(value);
  }
  tokenBalance(_token: Address, owner: Address) {
    this.balanceReads++;
    return this.#read(this.balances.get(owner.toLowerCase()) ?? 0n);
  }
  tokenDecimals() {
    return this.#read(18);
  }
  agentOwner(_registry: Address, agent: bigint) {
    return this.#read(this.agents.get(agent));
  }
  async quoteExactOutput({ amountOut }: { amountOut: bigint }) {
    if (this.tokensPerUsd === undefined) throw new Error("no pool");
    return this.#read((amountOut * this.tokensPerUsd) / 1_000_000n);
  }
  async checkTransfer(query: TransferQuery) {
    this.checked.push(query);
    return this.transfer;
  }
  async verifyMessage() {
    return false;
  }
  blockNumber() {
    return this.#read(this.head);
  }
  async burnLogs(_token: Address, _from: Address, from: number, to: number) {
    return this.burns.filter((log) => log.blockNumber >= from && log.blockNumber <= to);
  }
}

export class FakeFacilitator implements Facilitator {
  invalidReason: string | undefined;
  settleResult: Partial<SettleResponse> = {};
  settleThrows = 0;
  verified = 0;
  settled = 0;
  async verify() {
    this.verified++;
    return this.invalidReason
      ? { isValid: false, invalidReason: this.invalidReason }
      : { isValid: true };
  }
  async settle(): Promise<SettleResponse> {
    if (this.settleThrows-- > 0) throw new Error("timeout");
    this.settled++;
    return {
      success: true,
      transaction: `0x${randomBytes(32).toString("hex")}`,
      network: "eip155:84532",
      ...this.settleResult,
    } as SettleResponse;
  }
}

/** A treasury whose transactions do what the test says. */
export class FakeTreasury implements TreasuryWallet {
  readonly signed: { token: Address; amount: bigint }[] = [];
  readonly sent: Hex[] = [];
  result: ForwardStatus = "confirmed";
  failSign = false;
  onSend: () => void = () => {};
  async signForward(token: Address, amount: bigint) {
    if (this.failSign) throw new Error("insufficient balance");
    this.signed.push({ token, amount });
    const raw = `0x${randomBytes(32).toString("hex")}` as const;
    return { hash: raw, raw, nonce: this.signed.length };
  }
  async send(raw: Hex) {
    this.sent.push(raw);
    this.onSend();
  }
  async status() {
    return this.sent.length ? this.result : "pending";
  }
}

/** Behaves like the contract: records once and refuses what it is told to. */
export class FakeRegistry implements BillingRegistry {
  readonly bindings = new Map<string, { owner: Address; agent: bigint | undefined }>();
  readonly receipts = new Map<string, ReceiptRecord>();
  readonly heartbeats: HeartbeatRecord[] = [];
  refuse: (kind: string, subject: unknown) => string | undefined = () => undefined;
  down = false;
  /** The write succeeds, but the answer never arrives. */
  crashAfterWrite = false;

  #write(kind: string, subject: unknown, exists: boolean, write: () => void): RegistryResult {
    if (this.down) throw new Error("rpc down");
    if (exists) return { status: "exists" };
    const error = this.refuse(kind, subject);
    if (error) return { status: "refused", error };
    write();
    if (this.crashAfterWrite) throw new Error("connection lost");
    return { status: "recorded", txHash: `0x${randomBytes(32).toString("hex")}` };
  }
  async bind(id: Hex, owner: Address, agent: bigint | undefined) {
    return this.#write("binding", agent, this.bindings.has(id), () => this.bindings.set(id, { owner, agent }));
  }
  async receipt(r: ReceiptRecord) {
    if (!this.bindings.has(r.desktopId)) throw new Error("DesktopNotBound");
    return this.#write("receipt", r.paymentTx, this.receipts.has(r.paymentTx), () => this.receipts.set(r.paymentTx, r));
  }
  async heartbeat(h: HeartbeatRecord) {
    return this.#write("heartbeat", h.erc8004AgentId, false, () => this.heartbeats.push(h));
  }
}

export async function setup(env: Record<string, string> = {}) {
  const config = loadApiConfig({
    DATABASE_URL: "unused",
    CLACK_API_SECRET: "a".repeat(32),
    CLACK_AGENT_KEY: "b".repeat(32),
    X402_ENFORCE: "false",
    TREASURY_ADDRESS: TREASURY,
    PROTOCOL_TOKEN_ADDRESS: CLACK,
    DESKTOP_HOURLY_USD: "0.10",
    MAX_ACTIVE_DESKTOPS: "20",
    RATE_LIMIT_PER_MINUTE: "10000",
    WEBHOOK_ALLOW_PRIVATE: "true",
    ...env,
  });
  const db = await createTestDatabase();
  const driver = new FakeDriver();
  const chain = new FakeChain();
  const facilitator = new FakeFacilitator();
  const treasury = new FakeTreasury();
  const registry = new FakeRegistry();
  const services = createServices({
    config, db, driver: driver as unknown as RuntimeDriver, chain, facilitator, treasury, registry,
  });
  const app = await buildApp(services);
  cleanups.push(() => app.close());

  const wallet = () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const address = account.address.toLowerCase() as Address;
    const { accessToken } = services.auth.accessToken(address);
    const headers = { authorization: `Bearer ${accessToken}` };
    return { account, address, accessToken, headers, identity: { wallet: address } };
  };
  type Wallet = ReturnType<typeof wallet>;

  const call = async (
    method: "GET" | "POST" | "DELETE",
    url: string,
    options: { as?: Wallet; body?: object; headers?: Record<string, string> } = {},
  ) => {
    const response = await app.inject({
      method,
      url,
      headers: { ...options.as?.headers, ...options.headers },
      ...(options.body ? { payload: options.body } : {}),
    });
    return {
      status: response.statusCode,
      headers: response.headers as Record<string, string>,
      text: response.body,
      body: response.headers["content-type"]?.toString().includes("json") ? response.json() : undefined,
    };
  };
  /** A running desktop, without going through payment. */
  const desktop = async (owner: Wallet, values: Partial<typeof schema.desktops.$inferInsert> = {}) => {
    const id = randomUUID();
    await driver.createDesktop({ desktopId: id });
    await db.insert(schema.desktops).values({
      id,
      ownerWallet: owner.address,
      status: "running",
      leaseExpiresAt: new Date(Date.now() + 3_600_000),
      ...values,
    });
    return id;
  };
  return { config, db, driver, chain, facilitator, treasury, registry, services, app, wallet, call, desktop };
}
export type Harness = Awaited<ReturnType<typeof setup>>;
export type Wallet = ReturnType<Harness["wallet"]>;
export const hex = (value: string) => value as Hex;
export const onCleanup = (cleanup: () => Promise<unknown>) => cleanups.push(cleanup);
