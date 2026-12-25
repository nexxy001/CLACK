import { and, eq } from "drizzle-orm";
import type { Database } from "./db/client.ts";
import { desktops } from "./db/schema.ts";
import { ApiError, notFound } from "./errors.ts";
import type { EventService } from "./webhooks.ts";

export type ControlMode = "AGENT_CONTROL" | "HUMAN_CONTROL";
export type Controller = "human" | "agent";

export interface ControlState {
  mode: ControlMode;
  reason: string | null;
  changedAt: string | null;
}

/** Longest a takeover waits for an agent action that is already running. */
const DRAIN_MS = 5000;

/**
 * Decides who may use a desktop's mouse and keyboard.
 *
 *   AGENT_CONTROL --take--> HUMAN_CONTROL --hand back--> AGENT_CONTROL
 *
 * The mode lives in Postgres. In-flight actions and open live views are tracked
 * in this process, so run a single API instance.
 */
export class TakeoverService {
  readonly #db: Database;
  readonly #events: Pick<EventService, "record">;
  readonly #drainMs: number;
  readonly #inFlight = new Map<string, Set<Promise<unknown>>>();
  readonly #listeners = new Map<string, Set<(mode: ControlMode) => void>>();

  constructor(options: {
    db: Database;
    events: Pick<EventService, "record">;
    drainMs?: number;
  }) {
    this.#db = options.db;
    this.#events = options.events;
    this.#drainMs = options.drainMs ?? DRAIN_MS;
  }

  async state(desktopId: string): Promise<ControlState> {
    const [row] = await this.#db
      .select({
        mode: desktops.controlMode,
        reason: desktops.controlReason,
        changedAt: desktops.controlChangedAt,
      })
      .from(desktops)
      .where(eq(desktops.id, desktopId));
    if (!row) throw notFound("Desktop");
    return { ...row, changedAt: row.changedAt?.toISOString() ?? null };
  }

  /** Throws `human_takeover_active` while a human is in control. */
  async assertAgentControl(desktopId: string): Promise<void> {
    const { mode, reason, changedAt } = await this.state(desktopId);
    if (mode === "AGENT_CONTROL") return;
    throw new ApiError(
      423,
      "human_takeover_active",
      "A human is controlling this desktop. Retry after they hand control back",
      { control: { mode, reason, changedAt } },
    );
  }

  /** Runs one agent GUI action, or refuses it if a human is in control. */
  async runAgentAction<T>(desktopId: string, action: () => Promise<T>): Promise<T> {
    // Register before checking the mode. A takeover does the reverse (sets the
    // mode, then waits), so an action is always either refused or waited for.
    const actions = this.#inFlight.get(desktopId) ?? new Set();
    this.#inFlight.set(desktopId, actions);
    const running = (async () => {
      await this.assertAgentControl(desktopId);
      return action();
    })();
    actions.add(running);
    try {
      return await running;
    } finally {
      actions.delete(running);
      if (actions.size === 0) this.#inFlight.delete(desktopId);
    }
  }

  /** Pauses the agent. Resolves once the human has the desktop to themselves. */
  async take(desktopId: string, by: Controller, reason?: string): Promise<ControlState> {
    const changed = await this.#transition(desktopId, "HUMAN_CONTROL", reason ?? null);
    await this.#drain(desktopId);
    if (changed) {
      this.#announce(desktopId, "HUMAN_CONTROL");
      await this.#events.record(desktopId, "control.taken", { by, reason: reason ?? null });
    }
    return this.state(desktopId);
  }

  /** Gives the desktop back to the agent and tells it so. */
  async handBack(desktopId: string, by: Controller | "system"): Promise<ControlState> {
    const changed = await this.#transition(desktopId, "AGENT_CONTROL", null, () =>
      // Human input stops before the agent may act.
      this.#announce(desktopId, "AGENT_CONTROL"),
    );
    if (changed) await this.#events.record(desktopId, "control.returned", { by });
    return this.state(desktopId);
  }

  /** Calls `listener` on every change until the returned function is called. */
  subscribe(desktopId: string, listener: (mode: ControlMode) => void): () => void {
    const listeners = this.#listeners.get(desktopId) ?? new Set();
    this.#listeners.set(desktopId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#listeners.delete(desktopId);
    };
  }

  /** Returns false if the desktop was already in that mode. */
  async #transition(
    desktopId: string,
    to: ControlMode,
    reason: string | null,
    beforeCommit?: () => void,
  ): Promise<boolean> {
    const from = to === "HUMAN_CONTROL" ? "AGENT_CONTROL" : "HUMAN_CONTROL";
    return this.#db.transaction(async (tx) => {
      // Conditional, so of two racing calls exactly one makes the change.
      const rows = await tx
        .update(desktops)
        .set({ controlMode: to, controlReason: reason, controlChangedAt: new Date() })
        .where(and(eq(desktops.id, desktopId), eq(desktops.controlMode, from)))
        .returning({ id: desktops.id });
      if (rows.length > 0) beforeCommit?.();
      return rows.length > 0;
    });
  }

  async #drain(desktopId: string): Promise<void> {
    const actions = this.#inFlight.get(desktopId);
    if (!actions) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise((resolve) => (timer = setTimeout(resolve, this.#drainMs)));
    await Promise.race([Promise.allSettled([...actions]), timeout]);
    clearTimeout(timer);
  }

  #announce(desktopId: string, mode: ControlMode) {
    for (const listener of this.#listeners.get(desktopId) ?? []) listener(mode);
  }
}
