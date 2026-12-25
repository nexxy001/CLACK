import { createHmac, randomUUID } from "node:crypto";
import { KeyedMutex, type AgentScope, type RuntimeDriver, type SnapshotInfo } from "@clack/desktop-runtime";
import type { PaymentPayload, SettleResponse } from "@x402/core/types";
import { and, count, desc, eq, inArray, ne } from "drizzle-orm";
import type { Address } from "viem";
import { GUI_ACTIONS, runners, type ActionInput, type ActionName } from "./actions.ts";
import type { AuthService, Identity } from "./auth.ts";
import { lower, type Chain } from "./chain.ts";
import type { ApiConfig } from "./config.ts";
import type { Database } from "./db/client.ts";
import { desktops, snapshots } from "./db/schema.ts";
import { ApiError, notFound } from "./errors.ts";
import { claimedPayer, LEASE_HOURS, type PaymentService, type VerifiedPayment } from "./payments.ts";
import type { PricingService, TokenSymbol } from "./pricing.ts";
import type { TakeoverService } from "./takeover.ts";
import { assertWebhookUrl, type EventService } from "./webhooks.ts";

export type Desktop = typeof desktops.$inferSelect;
export type Snapshot = typeof snapshots.$inferSelect;

export interface CreateInput {
  erc8004AgentId?: string | undefined;
  paymentToken?: TokenSymbol | undefined;
  snapshotId?: string | undefined;
  webhookUrl?: string | undefined;
  /** Wallet that will pay, so that its holder discount can be quoted. */
  payerWallet?: string | undefined;
}
export interface RenewInput {
  paymentToken?: TokenSymbol | undefined;
  payerWallet?: string | undefined;
}
export interface Paid<T> {
  value: T;
  /** Absent when payment is not enforced. */
  settlement?: SettleResponse;
}

const LEASE_MS = LEASE_HOURS * 3_600_000;
/** Automatic pre-restore snapshots kept for each desktop. */
const SAFETY_SNAPSHOTS = 3;
const ACTIVE = ["provisioning", "running"] as const;

export class DesktopService {
  readonly #config: ApiConfig;
  readonly #db: Database;
  readonly #driver: RuntimeDriver;
  readonly #chain: Chain;
  readonly #pricing: PricingService;
  readonly #payments: PaymentService;
  readonly #takeover: TakeoverService;
  readonly #events: EventService;
  readonly #auth: AuthService;
  /** Serialises lifecycle changes of one desktop, including the lease worker's. */
  readonly locks = new KeyedMutex();
  /** Capacity is counted and reserved under this lock. */
  readonly #capacity = new KeyedMutex();
  /** Places held by renewals that have not started their desktop yet. */
  readonly #resuming = new Map<string, string>();

  constructor(options: {
    config: ApiConfig;
    db: Database;
    driver: RuntimeDriver;
    chain: Chain;
    pricing: PricingService;
    payments: PaymentService;
    takeover: TakeoverService;
    events: EventService;
    auth: AuthService;
  }) {
    this.#config = options.config;
    this.#db = options.db;
    this.#driver = options.driver;
    this.#chain = options.chain;
    this.#pricing = options.pricing;
    this.#payments = options.payments;
    this.#takeover = options.takeover;
    this.#events = options.events;
    this.#auth = options.auth;
  }

  /** The data secret of a wallet. Derived, so it is never stored. */
  scope(wallet: string): AgentScope {
    const secret = createHmac("sha256", this.#config.agentKey)
      .update(`clack/agent-scope/${wallet}`)
      .digest("base64url");
    return { ownerId: wallet, secret };
  }

  // --- Reading ---------------------------------------------------------------

  async get(desktopId: string): Promise<Desktop> {
    const [row] = await this.#db.select().from(desktops).where(eq(desktops.id, desktopId));
    if (!row) throw notFound("Desktop");
    return row;
  }

  /**
   * Loads a desktop the caller owns. Others get the same answer as for one that
   * does not exist. `live` also admits live-view tokens for this desktop.
   */
  async owned(desktopId: string, identity: Identity | undefined, live = false): Promise<Desktop> {
    if (!identity) throw new ApiError(401, "unauthorized", "Sign in with your wallet first");
    if (identity.onlyDesktop !== undefined && (!live || identity.onlyDesktop !== desktopId)) {
      throw new ApiError(403, "forbidden", "This link can only view and control its own desktop");
    }
    const row = await this.get(desktopId);
    if (row.ownerWallet !== identity.wallet) throw notFound("Desktop");
    return row;
  }

  list(identity: Identity | undefined, erc8004AgentId?: string): Promise<Desktop[]> {
    const wallet = requireWallet(identity);
    return this.#db
      .select()
      .from(desktops)
      .where(
        and(
          eq(desktops.ownerWallet, wallet),
          ne(desktops.status, "failed"),
          ne(desktops.status, "deleted"),
          erc8004AgentId ? eq(desktops.erc8004AgentId, erc8004AgentId) : undefined,
        ),
      )
      .orderBy(desc(desktops.createdAt))
      .limit(200);
  }

  /** A desktop that is up and paid for. */
  async #usable(desktopId: string, identity: Identity | undefined, live = false): Promise<Desktop> {
    const row = await this.owned(desktopId, identity, live);
    if (row.status === "deleted" || row.status === "failed") throw notFound("Desktop");
    if (!leaseActive(row)) {
      throw new ApiError(402, "lease_expired", "The lease has expired. Renew it; your data is kept", {
        status: row.status,
        leaseExpiresAt: row.leaseExpiresAt,
      });
    }
    if (row.status !== "running") {
      throw new ApiError(503, "desktop_not_ready", `The desktop is ${row.status}. Try again shortly`);
    }
    return row;
  }

  // --- Renting ---------------------------------------------------------------

  async create(
    input: CreateInput,
    identity: Identity | undefined,
    payment?: PaymentPayload,
  ): Promise<Paid<Desktop>> {
    if (identity?.onlyDesktop) requireWallet(identity);
    const paying = this.#payments.enforced;
    // Without a login the payer becomes the owner; settling proves the wallet.
    const payerHint = payment ? claimedPayer(payment) : hint(input.payerWallet);
    const owner = identity?.wallet ?? (paying ? payerHint : undefined);
    if (!owner && !paying) requireWallet(identity);

    // Refuse what cannot be delivered before asking anyone to pay for it.
    if (input.webhookUrl) assertWebhookUrl(input.webhookUrl, this.#config);
    if (owner) await this.#checkClaims(owner, input);
    await this.#capacity.run("all", () => this.#assertCapacity(owner));

    let verified: VerifiedPayment | undefined;
    if (paying) {
      const payer = hint(input.payerWallet) ?? identity?.wallet ?? payerHint;
      verified = await this.#payments.verify(
        {
          kind: "create",
          ...(payer ? { payer } : {}),
          ...(input.paymentToken ? { token: input.paymentToken } : {}),
        },
        payment,
      );
    }
    const wallet = identity?.wallet ?? verified?.payer;
    if (!wallet) throw new ApiError(401, "unauthorized", "Sign in with your wallet first");

    const desktopId = randomUUID();
    try {
      await this.#capacity.run("all", async () => {
        await this.#assertCapacity(wallet);
        await this.#db.insert(desktops).values({
          id: desktopId,
          ownerWallet: wallet,
          erc8004AgentId: input.erc8004AgentId ?? null,
          webhookUrl: input.webhookUrl ?? null,
          status: "provisioning",
        });
      });
    } catch (error) {
      await verified?.cancel("no capacity");
      throw error;
    }

    return this.locks.run(desktopId, async () => {
      try {
        await this.#driver.createDesktop({
          desktopId,
          scope: this.scope(wallet),
          ...(input.snapshotId ? { snapshotId: input.snapshotId } : {}),
        });
      } catch (error) {
        await this.#update(desktopId, { status: "failed" });
        await verified?.cancel("provisioning failed");
        console.error(`desktop ${desktopId}: provisioning failed:`, error);
        throw new ApiError(503, "provisioning_failed", "The desktop could not be started. You were not charged");
      }
      let settlement: SettleResponse | undefined;
      try {
        settlement = await verified?.settle(desktopId);
      } catch (error) {
        await this.#update(desktopId, { status: "failed" });
        await this.#driver.destroyDesktop(desktopId).catch(() => {});
        throw error;
      }
      const value = await this.#update(desktopId, {
        status: "running",
        leaseExpiresAt: new Date(Date.now() + LEASE_MS),
      });
      return settlement ? { value, settlement } : { value };
    });
  }

  /** Adds an hour. Also brings a suspended or archived desktop back. */
  async renew(
    desktopId: string,
    input: RenewInput,
    identity: Identity | undefined,
    payment?: PaymentPayload,
  ): Promise<Paid<Desktop>> {
    return this.locks.run(desktopId, async () => {
      // A payment signed by the owner is as good as a login.
      const payer = payment ? claimedPayer(payment) : hint(input.payerWallet);
      const caller =
        identity ?? (this.#payments.enforced && payer ? { wallet: payer } : undefined);
      const row = await this.owned(desktopId, caller);
      if (!["running", "suspended", "archived"].includes(row.status)) throw notFound("Desktop");

      const resumes = row.status !== "running";
      if (resumes) {
        await this.#capacity.run("all", async () => {
          await this.#assertCapacity(row.ownerWallet as Address);
          this.#resuming.set(desktopId, row.ownerWallet);
        });
      }
      try {
        let settlement: SettleResponse | undefined;
        if (this.#payments.enforced) {
          const discounted = hint(input.payerWallet) ?? payer ?? (row.ownerWallet as Address);
          const verified = await this.#payments.verify(
            {
              kind: "renew",
              desktopId,
              payer: discounted,
              ...(input.paymentToken ? { token: input.paymentToken } : {}),
            },
            payment,
          );
          settlement = await verified.settle(desktopId);
        }
        const base = Math.max(Date.now(), row.leaseExpiresAt?.getTime() ?? 0);
        let value = await this.#update(desktopId, { leaseExpiresAt: new Date(base + LEASE_MS) });
        if (resumes) {
          // Paid now, so a failed start is retried by the worker, not refunded.
          value = await this.#resume(value).catch((error: unknown) => {
            console.error(`desktop ${desktopId}: resume failed, will retry:`, error);
            return value;
          });
        }
        return settlement ? { value, settlement } : { value };
      } finally {
        this.#resuming.delete(desktopId);
      }
    });
  }

  /** Starts a suspended or archived desktop. The caller holds its lock. */
  async #resume(row: Desktop): Promise<Desktop> {
    const scope = this.scope(row.ownerWallet);
    if (row.status === "archived" && row.archiveSnapshotId) {
      await this.#driver.createDesktop({
        desktopId: row.id,
        scope,
        snapshotId: row.archiveSnapshotId,
      });
    } else {
      await this.#driver.startDesktop(row.id, scope);
    }
    // The hour starts when the desktop is usable, not while it boots.
    const minimum = Date.now() + LEASE_MS;
    const leaseExpiresAt = new Date(Math.max(row.leaseExpiresAt?.getTime() ?? 0, minimum));
    const value = await this.#update(row.id, {
      status: "running",
      archiveSnapshotId: null,
      leaseExpiresAt,
    });
    await this.#events.record(row.id, "desktop.resumed", { leaseExpiresAt });
    return value;
  }

  /** Retries paid desktops that did not come back, and drops half-made ones. */
  async reconcile(startup = false): Promise<void> {
    if (startup) {
      const stuck = await this.#db.select().from(desktops).where(eq(desktops.status, "provisioning"));
      for (const { id } of stuck) {
        await this.#driver.destroyDesktop(id).catch(() => {});
        await this.#update(id, { status: "failed" });
      }
      const running = await this.#db.select().from(desktops).where(eq(desktops.status, "running"));
      for (const row of running.filter(leaseActive)) {
        // After a host reboot, encrypted storage has to be unlocked again.
        await this.locks.run(row.id, async () => {
          const { state } = await this.#driver.getDesktop(row.id);
          if (state === "stopped") await this.#driver.startDesktop(row.id, this.scope(row.ownerWallet));
        }).catch((error: unknown) => console.error(`desktop ${row.id}: restart failed:`, error));
      }
    }
    const parked = await this.#db
      .select({ id: desktops.id })
      .from(desktops)
      .where(inArray(desktops.status, ["suspended", "archived"]));
    for (const { id } of parked) {
      await this.locks.run(id, async () => {
        const row = await this.get(id);
        if (row.status !== "running" && leaseActive(row)) await this.#resume(row);
      }).catch((error: unknown) => console.error(`desktop ${id}: resume failed:`, error));
    }
  }

  async destroy(desktopId: string, wipe: boolean, identity: Identity | undefined) {
    return this.locks.run(desktopId, async () => {
      const row = await this.owned(desktopId, identity);
      if (!["running", "suspended", "archived"].includes(row.status)) throw notFound("Desktop");
      let snapshotId = row.archiveSnapshotId;
      if (row.status !== "archived") {
        if (wipe) {
          await this.#driver.destroyDesktop(desktopId);
        } else {
          const final = await this.#driver.archiveDesktop(desktopId, this.scope(row.ownerWallet));
          await this.#addSnapshot(final, "archive");
          snapshotId = final.snapshotId;
        }
      }
      if (wipe) {
        const rows = await this.#db.select().from(snapshots).where(eq(snapshots.desktopId, desktopId));
        for (const snapshot of rows) await this.#removeSnapshot(snapshot);
        snapshotId = null;
      }
      await this.#update(desktopId, { status: "deleted", leaseExpiresAt: null, archiveSnapshotId: null });
      return { id: desktopId, status: "deleted" as const, snapshotId };
    });
  }

  // --- Using -----------------------------------------------------------------

  async act<A extends ActionName>(
    desktopId: string,
    name: A,
    input: ActionInput<A>,
    identity: Identity | undefined,
  ): Promise<object> {
    await this.#usable(desktopId, identity);
    const run = async () => runners[name](await this.#driver.control(desktopId), input);
    return GUI_ACTIONS.has(name) ? this.#takeover.runAgentAction(desktopId, run) : run();
  }

  async take(desktopId: string, by: "human" | "agent", reason: string | undefined, identity: Identity | undefined) {
    await this.#usable(desktopId, identity, true);
    return this.#takeover.take(desktopId, by, reason);
  }

  async handBack(desktopId: string, by: "human" | "agent", identity: Identity | undefined) {
    await this.owned(desktopId, identity, true);
    return this.#takeover.handBack(desktopId, by);
  }

  /** Links for a human. The token in them opens only this desktop. */
  async liveView(desktopId: string, identity: Identity | undefined) {
    const row = await this.#usable(desktopId, identity);
    const { token, expiresAt } = this.#auth.liveViewToken(row.ownerWallet as Address, desktopId);
    const api = this.#config.publicUrl.replace(/^http/, "ws");
    return {
      websocketUrl: `${api}/v1/desktops/${desktopId}/vnc?ticket=${token}`,
      // In the fragment, so it reaches neither server logs nor Referer headers.
      viewerUrl: this.#config.webUrl ? `${this.#config.webUrl}/desktops/${desktopId}#ticket=${token}` : null,
      expiresAt,
    };
  }

  /** Upstream for the live-view proxy. */
  async vnc(desktopId: string, identity: Identity | undefined) {
    await this.#usable(desktopId, identity, true);
    return this.#driver.vncEndpoint(desktopId);
  }

  // --- Snapshots -------------------------------------------------------------

  async listSnapshots(desktopId: string, identity: Identity | undefined): Promise<Snapshot[]> {
    await this.owned(desktopId, identity);
    return this.#db
      .select()
      .from(snapshots)
      .where(eq(snapshots.desktopId, desktopId))
      .orderBy(desc(snapshots.version));
  }

  snapshot(desktopId: string, identity: Identity | undefined): Promise<Snapshot> {
    return this.locks.run(desktopId, async () => {
      const row = await this.#usable(desktopId, identity);
      await this.#takeover.assertAgentControl(desktopId); // It restarts the desktop.
      const [used] = await this.#db
        .select({ n: count() })
        .from(snapshots)
        .where(and(eq(snapshots.desktopId, desktopId), eq(snapshots.kind, "manual")));
      if ((used?.n ?? 0) >= this.#config.maxSnapshots) {
        throw new ApiError(409, "snapshot_limit", `Delete a snapshot first; the limit is ${this.#config.maxSnapshots}`);
      }
      return this.#addSnapshot(
        await this.#driver.createSnapshot(desktopId, this.scope(row.ownerWallet)),
        "manual",
      );
    });
  }

  restore(desktopId: string, snapshotId: string, identity: Identity | undefined) {
    return this.locks.run(desktopId, async () => {
      const row = await this.#usable(desktopId, identity);
      await this.#takeover.assertAgentControl(desktopId);
      await this.#ownedSnapshot(snapshotId, row.ownerWallet);
      const { safetySnapshot } = await this.#driver.restoreSnapshot({
        desktopId,
        snapshotId,
        scope: this.scope(row.ownerWallet),
      });
      const safety = safetySnapshot ? await this.#addSnapshot(safetySnapshot, "safety") : null;
      const old = await this.#db
        .select()
        .from(snapshots)
        .where(and(eq(snapshots.desktopId, desktopId), eq(snapshots.kind, "safety")))
        .orderBy(desc(snapshots.version))
        .offset(SAFETY_SNAPSHOTS);
      for (const snapshot of old) await this.#removeSnapshot(snapshot);
      return { desktop: await this.get(desktopId), safetySnapshot: safety };
    });
  }

  async deleteSnapshot(snapshotId: string, identity: Identity | undefined): Promise<void> {
    const snapshot = await this.#ownedSnapshot(snapshotId, requireWallet(identity));
    await this.locks.run(snapshot.desktopId, async () => {
      const row = await this.get(snapshot.desktopId);
      if (row.archiveSnapshotId === snapshotId) {
        throw new ApiError(409, "snapshot_in_use", "This snapshot holds an archived desktop. Delete the desktop instead");
      }
      await this.#removeSnapshot(snapshot);
    });
  }

  async #ownedSnapshot(snapshotId: string, wallet: string): Promise<Snapshot> {
    const [row] = await this.#db
      .select()
      .from(snapshots)
      .where(and(eq(snapshots.id, snapshotId), eq(snapshots.ownerWallet, wallet)));
    if (!row) throw notFound("Snapshot");
    return row;
  }

  async #addSnapshot(info: SnapshotInfo, kind: Snapshot["kind"]): Promise<Snapshot> {
    const [row] = await this.#db
      .insert(snapshots)
      .values({
        id: info.snapshotId,
        desktopId: info.desktopId,
        ownerWallet: info.ownerId,
        version: info.version,
        sizeBytes: info.sizeBytes,
        kind,
        createdAt: new Date(info.createdAt),
      })
      .returning();
    return row as Snapshot;
  }

  async #removeSnapshot(snapshot: Snapshot): Promise<void> {
    await this.#driver
      .deleteSnapshot(snapshot.id, this.scope(snapshot.ownerWallet))
      .catch((error: { code?: string }) => {
        if (error.code !== "not_found") throw error;
      });
    await this.#db.delete(snapshots).where(eq(snapshots.id, snapshot.id));
  }

  // --- Used by the lease worker, which holds the desktop's lock ----------------

  async markSuspended(desktopId: string): Promise<void> {
    await this.#update(desktopId, { status: "suspended" });
    await this.#events.record(desktopId, "lease.expired", { dataKept: true });
    // A human who walked away must not leave the agent locked out for good.
    await this.#takeover.handBack(desktopId, "system");
  }

  async markArchived(desktopId: string, info: SnapshotInfo): Promise<void> {
    await this.#addSnapshot(info, "archive");
    await this.#update(desktopId, { status: "archived", archiveSnapshotId: info.snapshotId });
    await this.#events.record(desktopId, "desktop.archived", { snapshotId: info.snapshotId });
  }

  // --- Helpers -----------------------------------------------------------------

  async #update(desktopId: string, values: Partial<Desktop>): Promise<Desktop> {
    const [row] = await this.#db
      .update(desktops)
      .set(values)
      .where(eq(desktops.id, desktopId))
      .returning();
    if (!row) throw notFound("Desktop");
    return row;
  }

  /** The caller may only use an agent id and a snapshot that are theirs. */
  async #checkClaims(wallet: Address, input: CreateInput): Promise<void> {
    if (input.snapshotId) await this.#ownedSnapshot(input.snapshotId, wallet);
    if (input.erc8004AgentId !== undefined) {
      const holder = await this.#chain
        .agentOwner(this.#config.agentRegistry, BigInt(input.erc8004AgentId))
        .catch(() => {
          throw new ApiError(503, "registry_unavailable", "The ERC-8004 registry cannot be read right now");
        });
      if (!holder || lower(holder) !== wallet) {
        throw new ApiError(403, "agent_not_owned", "This wallet does not own that ERC-8004 agent");
      }
    }
  }

  async #assertCapacity(wallet: Address | undefined): Promise<void> {
    const active = await this.#db
      .select({ id: desktops.id, owner: desktops.ownerWallet })
      .from(desktops)
      .where(inArray(desktops.status, [...ACTIVE]));
    const owners = new Map(active.map((row) => [row.id, row.owner]));
    for (const [id, owner] of this.#resuming) owners.set(id, owner);
    if (owners.size >= this.#config.maxActiveDesktops) {
      throw new ApiError(503, "at_capacity", "All desktops are in use. Try again later");
    }
    if (!wallet) return;
    const { maxDesktops } = await this.#pricing.termsFor(wallet);
    if ([...owners.values()].filter((owner) => owner === wallet).length >= maxDesktops) {
      throw new ApiError(
        409,
        "desktop_limit",
        `This wallet may run ${maxDesktops} desktops at once. Holding more $CLACK raises the limit`,
        { maxDesktops },
      );
    }
  }
}

export function leaseActive(row: Pick<Desktop, "leaseExpiresAt">, now = Date.now()): boolean {
  return row.leaseExpiresAt !== null && row.leaseExpiresAt.getTime() > now;
}

const hint = (wallet: string | undefined) => (wallet ? lower(wallet) : undefined);

function requireWallet(identity: Identity | undefined): Address {
  if (!identity) throw new ApiError(401, "unauthorized", "Sign in with your wallet first");
  if (identity.onlyDesktop) {
    throw new ApiError(403, "forbidden", "This link can only view and control its own desktop");
  }
  return identity.wallet;
}
