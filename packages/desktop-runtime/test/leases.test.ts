import { expect, test } from "vitest";
import { LeaseReaper, type Lease, type LeaseStore } from "../src/leases.ts";
import { alice } from "./helpers.ts";

const HOUR = 3_600_000;
const now = new Date("2026-01-02T00:00:00Z");
const lease = (desktopId: string, hoursAgo: number, suspended = false): Lease => ({
  desktopId,
  expiresAt: new Date(now.getTime() - hoursAgo * HOUR),
  suspended,
});

test("suspends on expiry, archives after the grace period, skips renewals", async () => {
  const log: string[] = [];
  const store: LeaseStore = {
    listExpired: async () => [
      lease("broken", 1),
      lease("fresh", 1),
      lease("waiting", 2, true),
      lease("old", 25, true),
      lease("renewed", 30, true),
    ],
    isExpired: async (id) => id !== "renewed",
    getScope: async () => alice,
    markSuspended: async (id) => void log.push(`suspended ${id}`),
    markArchived: async (id, snapshot) => void log.push(`archived ${id} ${snapshot}`),
  };
  const driver = {
    stopDesktop: async (id: string) => {
      if (id === "broken") throw new Error("docker error");
    },
    archiveDesktop: async (desktopId: string) => ({
      snapshotId: "snap-1",
      desktopId,
      ownerId: "alice",
      version: 1,
      createdAt: now.toISOString(),
      sizeBytes: 1,
    }),
  };
  const result = await new LeaseReaper({ driver, store }).sweep(now);
  expect(result.suspended).toEqual(["fresh"]);
  expect(result.archived).toEqual(["old"]);
  expect(result.failed.map((f) => f.desktopId)).toEqual(["broken"]);
  expect(log).toEqual(["suspended fresh", "archived old snap-1"]);
});
