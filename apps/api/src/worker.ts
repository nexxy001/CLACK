import type { Services } from "./services.ts";

/** Starts the background jobs. The returned function stops them and waits. */
export function startWorker(services: Services): () => Promise<void> {
  const { config, desktops, leases, events, payments, liveness, stats, auth, margins, registry } = services;
  let stopped = false;
  const timers = new Set<NodeJS.Timeout>();
  const running = new Set<Promise<void>>();

  /** Repeats a job, starting the wait after it finishes so runs never overlap. */
  const every = (ms: number, name: string, job: () => Promise<unknown>) => {
    const run = () => {
      const current = job()
        .catch((error: unknown) => console.error(`worker: ${name} failed:`, error))
        .then(() => {
          running.delete(current);
          if (stopped) return;
          const timer = setTimeout(() => {
            timers.delete(timer);
            run();
          }, ms);
          timers.add(timer);
        });
      running.add(current);
    };
    run();
  };

  every(config.sweepMs, "lease sweep", () => leases.sweep());
  every(config.sweepMs, "resume", () => desktops.reconcile());
  every(5_000, "webhooks", () => events.deliverDue());
  every(30_000, "payment confirmation", () => payments.confirmPending());
  every(60_000, "margin forward", () => margins.forward());
  every(30_000, "registry", () => registry.sync());
  every(60_000, "heartbeats", () => liveness.heartbeatAll());
  every(60_000, "burn index", () => stats.indexBurns());
  every(3_600_000, "login cleanup", () => auth.purgeExpired());

  return async () => {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    await Promise.all(running);
  };
}
