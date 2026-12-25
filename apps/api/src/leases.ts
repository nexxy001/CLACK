import { LeaseReaper, type LeaseStore, type RuntimeDriver, type SnapshotInfo } from "@clack/desktop-runtime";
import { and, inArray, lte } from "drizzle-orm";
import type { Database } from "./db/client.ts";
import { desktops } from "./db/schema.ts";
import { leaseActive, type DesktopService } from "./desktops.ts";

export interface LeaseSweep {
  suspended: string[];
  archived: string[];
  failed: string[];
}

/**
 * Connects the runtime's LeaseReaper to Postgres. Unpaid desktops are first
 * suspended with /data intact, and much later moved into an encrypted snapshot.
 * Data is never deleted here.
 */
export class LeaseWorker {
  readonly #db: Database;
  readonly #driver: RuntimeDriver;
  readonly #desktops: DesktopService;
  readonly #archiveAfterMs: number;

  constructor(options: {
    db: Database;
    driver: RuntimeDriver;
    desktops: DesktopService;
    archiveAfterMs: number;
  }) {
    this.#db = options.db;
    this.#driver = options.driver;
    this.#desktops = options.desktops;
    this.#archiveAfterMs = options.archiveAfterMs;
  }

  async sweep(now = new Date()): Promise<LeaseSweep> {
    const result: LeaseSweep = { suspended: [], archived: [], failed: [] };
    const expired = await this.#db
      .select({ id: desktops.id })
      .from(desktops)
      .where(
        and(
          inArray(desktops.status, ["running", "suspended"]),
          lte(desktops.leaseExpiresAt, now),
        ),
      );
    for (const { id } of expired) {
      // One reaper run per desktop, under the lock that renewals also take. A
      // renewal is therefore either seen by isExpired or waits its turn.
      const swept = await this.#desktops.locks.run(id, () => this.#reap(id, now));
      result.suspended.push(...swept.suspended);
      result.archived.push(...swept.archived);
      for (const { error } of swept.failed) {
        console.error(`desktop ${id}: lease sweep failed:`, error);
        result.failed.push(id);
      }
    }
    return result;
  }

  async #reap(id: string, now: Date) {
    let archived: SnapshotInfo | undefined;
    const store: LeaseStore = {
      listExpired: async () => {
        const row = await this.#desktops.get(id);
        if (!row.leaseExpiresAt || !["running", "suspended"].includes(row.status)) return [];
        return [
          { desktopId: id, expiresAt: row.leaseExpiresAt, suspended: row.status === "suspended" },
        ];
      },
      isExpired: async () => !leaseActive(await this.#desktops.get(id), now.getTime()),
      getScope: async () => this.#desktops.scope((await this.#desktops.get(id)).ownerWallet),
      markSuspended: () => this.#desktops.markSuspended(id),
      markArchived: async () => {
        if (archived) await this.#desktops.markArchived(id, archived);
      },
    };
    const reaper = new LeaseReaper({
      driver: {
        stopDesktop: (desktopId) => this.#driver.stopDesktop(desktopId),
        archiveDesktop: async (desktopId, scope) => {
          archived = await this.#driver.archiveDesktop(desktopId, scope);
          return archived;
        },
      },
      store,
      archiveAfterMs: this.#archiveAfterMs,
    });
    return reaper.sweep(now);
  }
}
