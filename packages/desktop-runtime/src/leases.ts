import type { RuntimeDriver } from "./driver.ts";
import type { AgentScope } from "./keys.ts";

export interface Lease {
  desktopId: string;
  expiresAt: Date;
  /** Already suspended by an earlier sweep. */
  suspended: boolean;
}

/** Lease persistence, implemented by the control plane (Postgres in Phase 2). */
export interface LeaseStore {
  /** Leases past `expiresAt` that have not been archived. */
  listExpired(now: Date): Promise<Lease[]>;
  /** Re-read just before acting, since a renewal may have landed meanwhile. */
  isExpired(desktopId: string, now: Date): Promise<boolean>;
  getScope(desktopId: string): Promise<AgentScope>;
  markSuspended(desktopId: string): Promise<void>;
  markArchived(desktopId: string, snapshotId: string): Promise<void>;
}

export interface SweepResult {
  suspended: string[];
  archived: string[];
  failed: { desktopId: string; error: unknown }[];
}

/**
 * Suspends desktops as soon as their hourly lease expires, and archives them to
 * an encrypted snapshot once they have stayed unpaid for the grace period.
 */
export class LeaseReaper {
  readonly #driver: Pick<RuntimeDriver, "stopDesktop" | "archiveDesktop">;
  readonly #store: LeaseStore;
  readonly #archiveAfterMs: number;

  constructor(options: {
    driver: Pick<RuntimeDriver, "stopDesktop" | "archiveDesktop">;
    store: LeaseStore;
    /** How long a suspended desktop stays instantly resumable. Default 24 hours. */
    archiveAfterMs?: number;
  }) {
    this.#driver = options.driver;
    this.#store = options.store;
    this.#archiveAfterMs = options.archiveAfterMs ?? 24 * 60 * 60 * 1000;
  }

  /** Run this on a timer. One failing desktop does not hold up the others. */
  async sweep(now = new Date()): Promise<SweepResult> {
    const result: SweepResult = { suspended: [], archived: [], failed: [] };
    for (const lease of await this.#store.listExpired(now)) {
      const { desktopId } = lease;
      try {
        if (!(await this.#store.isExpired(desktopId, now))) continue;
        if (now.getTime() - lease.expiresAt.getTime() >= this.#archiveAfterMs) {
          const scope = await this.#store.getScope(desktopId);
          const snapshot = await this.#driver.archiveDesktop(desktopId, scope);
          await this.#store.markArchived(desktopId, snapshot.snapshotId);
          result.archived.push(desktopId);
        } else if (!lease.suspended) {
          await this.#driver.stopDesktop(desktopId);
          await this.#store.markSuspended(desktopId);
          result.suspended.push(desktopId);
        }
      } catch (error) {
        result.failed.push({ desktopId, error });
      }
    }
    return result;
  }
}
