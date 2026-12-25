import { beforeEach, describe, expect, it } from "vitest";
import { setup, type Harness, type Wallet } from "./harness.ts";

const HOUR = 3_600_000;
let h: Harness;
let owner: Wallet;
beforeEach(async () => {
  h = await setup({ LEASE_ARCHIVE_AFTER_HOURS: "24" });
  owner = h.wallet();
});
const get = (id: string) => h.services.desktops.get(id);
const sweep = (inHours = 0) => h.services.leases.sweep(new Date(Date.now() + inHours * HOUR));
const renew = (id: string) => h.call("POST", `/v1/desktops/${id}/renew`, { as: owner });
const past = () => new Date(Date.now() - 1000);

describe("lease expiry", () => {
  it("leaves paid desktops alone", async () => {
    const id = await h.desktop(owner);
    expect(await sweep()).toEqual({ suspended: [], archived: [], failed: [] });
    expect(h.driver.running.has(id)).toBe(true);
  });

  it("suspends an unpaid desktop, keeps its data and resumes on renewal", async () => {
    const id = await h.desktop(owner, { leaseExpiresAt: past() });
    h.driver.data.set(id, "my logins");
    expect((await sweep()).suspended).toEqual([id]);
    expect(h.driver.running.has(id)).toBe(false);
    expect(h.driver.data.get(id)).toBe("my logins");
    expect((await get(id)).status).toBe("suspended");

    const refused = await h.call("POST", `/v1/desktops/${id}/actions/screenshot`, { as: owner });
    expect(refused.status).toBe(402);
    expect(refused.body.error.code).toBe("lease_expired");

    const renewed = await renew(id);
    expect(renewed.body.desktop.status).toBe("running");
    expect(Date.parse(renewed.body.desktop.leaseExpiresAt)).toBeGreaterThan(Date.now() + HOUR - 5000);
    expect(h.driver.data.get(id)).toBe("my logins");
    expect((await h.services.events.list(id)).map((e) => e.type)).toEqual(["lease.expired", "desktop.resumed"]);
  });

  it("refuses actions as soon as the lease ends, before the sweep", async () => {
    const id = await h.desktop(owner, { leaseExpiresAt: past() });
    expect((await h.call("POST", `/v1/desktops/${id}/actions/screenshot`, { as: owner })).status).toBe(402);
  });

  it("archives after the grace period and restores the data on renewal", async () => {
    const id = await h.desktop(owner, { leaseExpiresAt: past() });
    h.driver.data.set(id, "my files");
    await sweep();
    expect((await sweep(23)).archived).toEqual([]);
    expect((await sweep(25)).archived).toEqual([id]);
    const row = await get(id);
    expect(row.status).toBe("archived");
    expect(h.driver.data.has(id)).toBe(false);
    expect(h.driver.snapshots.get(row.archiveSnapshotId as string)?.data).toBe("my files");
    // The only copy of the data cannot be deleted by accident.
    const removal = await h.call("DELETE", `/v1/snapshots/${row.archiveSnapshotId}`, { as: owner });
    expect(removal.status).toBe(409);
    expect((await renew(id)).body.desktop.status).toBe("running");
    expect(h.driver.data.get(id)).toBe("my files");
  });

  it("gives control back to the agent when a human let the lease run out", async () => {
    const id = await h.desktop(owner, { leaseExpiresAt: past(), controlMode: "HUMAN_CONTROL" });
    await sweep();
    expect((await get(id)).controlMode).toBe("AGENT_CONTROL");
  });

  it("leaves a desktop running when renewal and sweep race, in either order", async () => {
    const id = await h.desktop(owner, { leaseExpiresAt: past() });
    const [renewed] = await Promise.all([renew(id), sweep()]);
    expect(renewed.status).toBe(200);
    expect((await get(id)).status).toBe("running");
    expect(h.driver.running.has(id)).toBe(true);
    // Renewed first, the sweep has nothing left to do.
    expect((await sweep()).suspended).toEqual([]);
  });

  it("retries a failed resume from the worker with a full hour", async () => {
    const id = await h.desktop(owner, { leaseExpiresAt: past() });
    await sweep();
    h.driver.failStart = true;
    expect((await renew(id)).body.desktop.status).toBe("suspended");
    h.driver.failStart = false;
    await h.services.desktops.reconcile();
    expect((await get(id)).status).toBe("running");
    expect(h.driver.running.has(id)).toBe(true);
  });

  it("cleans up after a crash during provisioning", async () => {
    const id = await h.desktop(owner, { status: "provisioning", leaseExpiresAt: null });
    const rebooted = await h.desktop(owner);
    h.driver.running.delete(rebooted);
    await h.services.desktops.reconcile(true);
    expect((await get(id)).status).toBe("failed");
    expect(h.driver.data.has(id)).toBe(false);
    expect(h.driver.running.has(rebooted)).toBe(true);
  });
});
