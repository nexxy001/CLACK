import { and, asc, desc, eq, exists, gte, isNotNull, isNull, notExists, notInArray, or } from "drizzle-orm";
import {
  BaseError,
  ContractFunctionRevertedError,
  parseAbi,
  WaitForTransactionReceiptTimeoutError,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { lower } from "./chain.ts";
import type { ApiConfig } from "./config.ts";
import type { Database } from "./db/client.ts";
import { desktops, heartbeats, payments, registryRecords } from "./db/schema.ts";
import { desktopIdHash } from "./liveness.ts";
import { createSenderClient } from "./treasury.ts";

export type RegistryResult =
  | { status: "recorded"; txHash: Hex }
  /** It was there already, for example because a crash hid the first success. */
  | { status: "exists" }
  /** The contract would revert, so nothing was sent. */
  | { status: "refused"; error: string };

export interface ReceiptRecord {
  desktopId: Hex;
  renewal: boolean;
  payer: Address;
  token: Address;
  amount: bigint;
  hours: number;
  paymentTx: Hex;
}
export interface HeartbeatRecord {
  erc8004AgentId: bigint;
  desktopId: Hex;
  timestamp: bigint;
  alive: boolean;
  signature: Hex;
}

/** The operator wallet, which writes to DesktopBillingRegistry. */
export interface BillingRegistry {
  bind(desktopId: Hex, owner: Address, erc8004AgentId: bigint | undefined): Promise<RegistryResult>;
  receipt(record: ReceiptRecord): Promise<RegistryResult>;
  heartbeat(record: HeartbeatRecord): Promise<RegistryResult>;
}

const abi = parseAbi([
  "struct DesktopBinding { address owner; uint64 boundAt; bool hasAgent; uint256 erc8004AgentId; }",
  "struct Heartbeat { bytes32 desktopId; uint64 timestamp; uint64 recordedAt; bool alive; }",
  "function getDesktopBinding(bytes32 desktopId) view returns (DesktopBinding)",
  "function getLatestHeartbeat(uint256 erc8004AgentId) view returns (Heartbeat)",
  "function isRecorded(bytes32 paymentTx) view returns (bool)",
  "function bindDesktop(bytes32 desktopId, address wallet, bool hasAgent, uint256 erc8004AgentId)",
  "function recordReceipt(bytes32 desktopId, uint8 kind, address payer, address token, uint256 amount, uint32 hoursPaid, bytes32 paymentTx)",
  "function recordHeartbeat(uint256 erc8004AgentId, bytes32 desktopId, uint64 timestamp, bool alive, bytes signature)",
  "error ZeroAddress()",
  "error ZeroValue()",
  "error NotOperator(address caller)",
  "error DesktopAlreadyBound(bytes32 desktopId)",
  "error DesktopNotBound(bytes32 desktopId)",
  "error AgentNotOwned(uint256 erc8004AgentId, address wallet)",
  "error UnexpectedAgentId()",
  "error AgentMismatch(bytes32 desktopId, uint256 erc8004AgentId)",
  "error PaymentAlreadyRecorded(bytes32 paymentTx)",
  "error InvalidHeartbeatSignature()",
  "error HeartbeatNotNewer(uint64 latest, uint64 given)",
  "error HeartbeatInFuture(uint64 timestamp)",
]);
const WAIT_MS = 60_000;
/** After this long an unmined transaction no longer blocks new ones. */
const PENDING_MS = 10 * 60_000;

export class BaseBillingRegistry implements BillingRegistry {
  readonly #address: Address;
  readonly #client;
  #pending: { hash: Hex; since: number } | undefined;

  constructor(options: { config: Pick<ApiConfig, "chainId" | "rpcUrl">; key: Hex; registry: Address }) {
    this.#address = options.registry;
    this.#client = createSenderClient(options.config, options.key);
  }

  async bind(desktopId: Hex, owner: Address, erc8004AgentId: bigint | undefined): Promise<RegistryResult> {
    const { owner: bound } = await this.#client.readContract({
      address: this.#address, abi, functionName: "getDesktopBinding", args: [desktopId],
    });
    if (bound !== zeroAddress) return { status: "exists" };
    return this.#send("bindDesktop", [desktopId, owner, erc8004AgentId !== undefined, erc8004AgentId ?? 0n]);
  }

  async receipt(r: ReceiptRecord): Promise<RegistryResult> {
    const known = await this.#client.readContract({
      address: this.#address, abi, functionName: "isRecorded", args: [r.paymentTx],
    });
    if (known) return { status: "exists" };
    const { desktopId, renewal, payer, token, amount, hours, paymentTx } = r;
    return this.#send("recordReceipt", [desktopId, renewal ? 1 : 0, payer, token, amount, hours, paymentTx]);
  }

  async heartbeat(h: HeartbeatRecord): Promise<RegistryResult> {
    const { timestamp } = await this.#client.readContract({
      address: this.#address, abi, functionName: "getLatestHeartbeat", args: [h.erc8004AgentId],
    });
    if (timestamp >= h.timestamp) return { status: "exists" };
    return this.#send("recordHeartbeat", [h.erc8004AgentId, h.desktopId, h.timestamp, h.alive, h.signature]);
  }

  /** Simulates, sends and waits. One transaction at a time, so nonces never race. */
  async #send(functionName: "bindDesktop" | "recordReceipt" | "recordHeartbeat", args: readonly unknown[]) {
    const client = this.#client;
    if (this.#pending) {
      const { hash, since } = this.#pending;
      const mined = await client.getTransactionReceipt({ hash }).catch(() => undefined);
      if (!mined && Date.now() - since < PENDING_MS) throw new Error(`Still waiting for ${hash}`);
      this.#pending = undefined;
      // It may have been this very record. The next run checks the contract first.
      if (mined) throw new Error(`${hash} was mined late; continuing on the next run`);
    }
    // The three argument lists are typed by the methods above.
    const call = { address: this.#address, abi, functionName, args } as never;
    let hash: Hex;
    try {
      await client.simulateContract(call);
      hash = await client.writeContract(call);
    } catch (error) {
      const revert =
        error instanceof BaseError ? error.walk((e) => e instanceof ContractFunctionRevertedError) : null;
      const name = (revert as ContractFunctionRevertedError | null)?.data?.errorName;
      // These two are about our setup or a lagging node, not about the record.
      if (!name || name === "NotOperator" || name === "DesktopNotBound") throw error;
      return { status: "refused" as const, error: name };
    }
    this.#pending = { hash, since: Date.now() };
    try {
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: WAIT_MS });
      this.#pending = undefined;
      if (receipt.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
      return { status: "recorded" as const, txHash: receipt.transactionHash };
    } catch (error) {
      if (error instanceof WaitForTransactionReceiptTimeoutError) throw new Error(`${functionName} not mined yet: ${hash}`);
      throw error;
    }
  }
}

const BATCH = 25;
const RETRY_MS = 3_600_000;

/**
 * Copies desktop bindings, confirmed receipts and signed heartbeats to
 * DesktopBillingRegistry. Runs behind the rentals, so a slow or failing Base
 * never holds one up. The contract refuses duplicates and is asked first, so
 * repeating a record after a crash is harmless.
 */
export class RegistryService {
  readonly #config: Pick<ApiConfig, "chainId" | "billingRegistry" | "registryHeartbeatMs">;
  readonly #db: Database;
  readonly #registry: BillingRegistry | undefined;

  constructor(options: {
    config: Pick<ApiConfig, "chainId" | "billingRegistry" | "registryHeartbeatMs">;
    db: Database;
    /** Without one, this does nothing. */
    registry?: BillingRegistry | undefined;
  }) {
    this.#config = options.config;
    this.#db = options.db;
    this.#registry = options.registry;
  }

  /** Runs one at a time. */
  async sync(): Promise<void> {
    const registry = this.#registry;
    const address = this.#config.billingRegistry && lower(this.#config.billingRegistry);
    if (!registry || !address) return;
    await this.#bindings(registry, address);
    await this.#receipts(registry, address);
    await this.#heartbeats(registry, address);
  }

  async #bindings(registry: BillingRegistry, address: string) {
    const paid = this.#db
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.desktopId, desktops.id), this.#confirmed));
    const rows = await this.#db
      .select()
      .from(desktops)
      .where(
        and(
          // Desktops that never worked are left out, unless money changed hands.
          or(notInArray(desktops.status, ["provisioning", "failed"]), exists(paid)),
          this.#open("binding", address, desktops.id),
        ),
      )
      .orderBy(asc(desktops.createdAt))
      .limit(BATCH);
    for (const row of rows) {
      const id = desktopIdHash(row.id);
      const owner = row.ownerWallet as Address;
      const agent = row.erc8004AgentId === null ? undefined : BigInt(row.erc8004AgentId);
      let result = await registry.bind(id, owner, agent);
      // The agent was sold since. The desktop and its receipts still count.
      if (result.status === "refused" && result.error === "AgentNotOwned") {
        result = await registry.bind(id, owner, undefined);
      }
      await this.#save("binding", address, row.id, result);
    }
  }

  async #receipts(registry: BillingRegistry, address: string) {
    const bound = this.#db
      .select({ key: registryRecords.key })
      .from(registryRecords)
      .where(and(this.#is("binding", address), eq(registryRecords.key, payments.desktopId), isNull(registryRecords.error)));
    const rows = await this.#db
      .select()
      .from(payments)
      .where(and(this.#confirmed, exists(bound), this.#open("receipt", address, payments.txHash)))
      .orderBy(asc(payments.settledAt))
      .limit(BATCH);
    for (const row of rows) {
      const result = await registry.receipt({
        desktopId: desktopIdHash(row.desktopId as string),
        renewal: row.kind === "renew",
        payer: row.payer as Address,
        token: row.tokenAddress as Address,
        amount: BigInt(row.amount),
        hours: row.hours,
        paymentTx: row.txHash as Hex,
      });
      await this.#save("receipt", address, row.txHash as string, result);
    }
  }

  /** The newest heartbeat of each agent, at most once per interval. */
  async #heartbeats(registry: BillingRegistry, address: string) {
    const since = new Date(Date.now() - this.#config.registryHeartbeatMs);
    const recent = await this.#db
      .select({ agentId: registryRecords.key })
      .from(registryRecords)
      .where(and(this.#is("heartbeat", address), gte(registryRecords.recordedAt, since)));
    const done = recent.map((r) => r.agentId);
    const rows = await this.#db
      .selectDistinctOn([heartbeats.erc8004AgentId])
      .from(heartbeats)
      .where(
        and(
          gte(heartbeats.checkedAt, since),
          done.length > 0 ? notInArray(heartbeats.erc8004AgentId, done) : undefined,
        ),
      )
      .orderBy(heartbeats.erc8004AgentId, desc(heartbeats.checkedAt))
      .limit(BATCH);
    for (const row of rows) {
      const result = await registry.heartbeat({
        erc8004AgentId: BigInt(row.erc8004AgentId),
        desktopId: desktopIdHash(row.desktopId),
        timestamp: BigInt(Math.floor(row.checkedAt.getTime() / 1000)),
        alive: row.alive,
        signature: row.signature as Hex,
      });
      await this.#save("heartbeat", address, row.erc8004AgentId, result);
    }
  }

  get #confirmed() {
    return and(
      eq(payments.status, "settled"),
      eq(payments.chainId, this.#config.chainId),
      isNotNull(payments.blockNumber),
      isNotNull(payments.desktopId),
    );
  }

  #is(kind: typeof registryRecords.$inferSelect.kind, address: string) {
    return and(
      eq(registryRecords.chainId, this.#config.chainId),
      eq(registryRecords.registry, address),
      eq(registryRecords.kind, kind),
    );
  }

  /** Not recorded yet. Refused records are tried again after an hour. */
  #open(kind: "binding" | "receipt", address: string, key: typeof desktops.id | typeof payments.txHash) {
    const settled = or(isNull(registryRecords.error), gte(registryRecords.recordedAt, new Date(Date.now() - RETRY_MS)));
    return notExists(
      this.#db
        .select({ key: registryRecords.key })
        .from(registryRecords)
        .where(and(this.#is(kind, address), eq(registryRecords.key, key), settled)),
    );
  }

  async #save(kind: typeof registryRecords.$inferSelect.kind, registry: string, key: string, result: RegistryResult) {
    const values = {
      txHash: result.status === "recorded" ? result.txHash : null,
      error: result.status === "refused" ? result.error : null,
      recordedAt: new Date(),
    };
    if (values.error) console.warn(`registry: ${kind} ${key} refused: ${values.error}`);
    await this.#db
      .insert(registryRecords)
      .values({ chainId: this.#config.chainId, registry, kind, key, ...values })
      .onConflictDoUpdate({
        target: [registryRecords.chainId, registryRecords.registry, registryRecords.kind, registryRecords.key],
        set: values,
      });
  }
}
