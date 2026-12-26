import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { heartbeats, registryRecords } from "../src/db/schema.ts";
import { desktopIdHash } from "../src/liveness.ts";
import { setup, type Harness, type Wallet } from "./harness.ts";
import { header, quote, sign } from "./pay.ts";

const REGISTRY = "0x00000000000000000000000000000000000000eE";
let h: Harness;
let owner: Wallet;
beforeEach(async () => {
  h = await setup({ BILLING_REGISTRY_ADDRESS: REGISTRY, X402_ENFORCE: "true" });
  owner = h.wallet();
});
const sync = () => h.services.registry.sync();
const records = () => h.db.select().from(registryRecords);
const pay = async (url: string, body: object = {}) => {
  const signed = await sign(await quote(h, url, body), owner);
  const response = await h.call("POST", url, { body, headers: header(signed) });
  expect(response.status).toBeLessThan(300);
  return response.body.desktop.id as string;
};
/** Moves every record of a kind into the past. */
const age = (kind: "binding" | "receipt" | "heartbeat", ms: number) =>
  h.db.update(registryRecords).set({ recordedAt: new Date(Date.now() - ms) }).where(eq(registryRecords.kind, kind));

describe("DesktopBillingRegistry", () => {
  it("does nothing without a registry address", async () => {
    h = await setup({ X402_ENFORCE: "false" });
    await h.desktop(h.wallet());
    await sync();
    expect(h.registry.bindings.size).toBe(0);
    expect((await h.call("GET", "/v1/stats")).body.registry).toBeNull();
  });

  it("records the binding, then the rental and the renewal, once", async () => {
    const id = await pay("/v1/desktops");
    await pay(`/v1/desktops/${id}/renew`, { payerWallet: owner.address });
    await sync();
    await sync();
    expect([...h.registry.bindings]).toEqual([[desktopIdHash(id), { owner: owner.address, agent: undefined }]]);
    const rows = [...h.registry.receipts.values()];
    expect(rows).toMatchObject([
      { desktopId: desktopIdHash(id), renewal: false, payer: owner.address, amount: 100_000n, hours: 1 },
      { renewal: true },
    ]);
    expect((await h.call("GET", "/v1/stats")).body.registry).toEqual({
      address: REGISTRY, bindings: 1, receipts: 2, agentsWithHeartbeat: 0,
    });
    const shown = (await h.call("GET", "/v1/receipts")).body.registryRecords;
    expect(shown).toHaveLength(3);
    expect(shown[0].explorerUrl).toMatch(/basescan\.org\/tx\/0x/);
    // Desktop ids are only published hashed.
    expect(JSON.stringify(shown)).not.toContain(id);
  });

  it("waits for the payment to be confirmed on Base", async () => {
    h.chain.transfer = { status: "pending" };
    await pay("/v1/desktops");
    await sync();
    expect(h.registry.receipts.size).toBe(0);
    h.chain.transfer = { status: "confirmed", blockNumber: 9 };
    await h.services.payments.confirmPending();
    await sync();
    expect(h.registry.receipts.size).toBe(1);
  });

  it("recovers when Base is down or an answer is lost, without repeating a record", async () => {
    const id = await pay("/v1/desktops"); // Rentals do not depend on the registry.
    h.registry.down = true;
    await expect(sync()).rejects.toThrow("rpc down");
    h.registry.down = false;
    h.registry.crashAfterWrite = true;
    await expect(sync()).rejects.toThrow("connection lost");
    expect(await records()).toEqual([]);
    h.registry.crashAfterWrite = false;
    await sync();
    expect(h.registry.bindings.size).toBe(1);
    expect(await records()).toMatchObject([{ kind: "binding", key: id, txHash: null, error: null }, { kind: "receipt" }]);
  });

  it("binds without the agent if it was sold in the meantime", async () => {
    const id = await h.desktop(owner, { erc8004AgentId: "7" });
    h.registry.refuse = (kind, agent) => (kind === "binding" && agent !== undefined ? "AgentNotOwned" : undefined);
    await sync();
    expect(h.registry.bindings.get(desktopIdHash(id))).toEqual({ owner: owner.address, agent: undefined });
  });

  it("does not let one refused record hold up the others, and retries it later", async () => {
    const first = await pay("/v1/desktops");
    await pay("/v1/desktops");
    const bad = desktopIdHash(first);
    let refused = "";
    h.registry.refuse = (kind, tx) => {
      if (kind !== "receipt" || (refused && refused !== tx)) return undefined;
      refused = tx as string;
      return "ZeroValue";
    };
    await sync();
    expect(h.registry.receipts.size).toBe(1);
    expect((await h.call("GET", "/v1/stats")).body.registry.receipts).toBe(1);
    h.registry.refuse = () => undefined;
    await sync();
    expect(h.registry.receipts.size).toBe(1); // Not hammered.
    await age("receipt", 3_700_000);
    await sync();
    expect([...h.registry.receipts.values()].map((r) => r.desktopId)).toContain(bad);
  });

  it("starts over for a newly deployed registry", async () => {
    await h.desktop(owner);
    await sync();
    h.registry.bindings.clear();
    h.config.billingRegistry = "0x00000000000000000000000000000000000000fF";
    await sync();
    expect(h.registry.bindings.size).toBe(1);
  });

  it("checkpoints each agent's newest signed heartbeat once per interval", async () => {
    await h.desktop(owner, { erc8004AgentId: "7" });
    const { receipt } = await h.services.liveness.probe("7");
    await sync();
    await h.services.liveness.probe("7");
    await sync();
    expect(h.registry.heartbeats).toEqual([
      {
        erc8004AgentId: 7n, desktopId: receipt.message.desktopId, alive: true,
        timestamp: BigInt(receipt.message.timestamp), signature: receipt.signature,
      },
    ]);
    await age("heartbeat", 3_700_000);
    await sync();
    expect(h.registry.heartbeats).toHaveLength(2);
    expect((await h.call("GET", "/v1/stats")).body.registry.agentsWithHeartbeat).toBe(1);
  });

  it("does not publish old heartbeats", async () => {
    const desktopId = await h.desktop(owner, { erc8004AgentId: "7" });
    await h.db.insert(heartbeats).values({
      erc8004AgentId: "7", desktopId, alive: true, signature: "0x", checkedAt: new Date(Date.now() - 7_200_000),
    });
    await sync();
    expect(h.registry.heartbeats).toEqual([]);
  });
});

describe("dashboard data", () => {
  it("lists agents with their latest heartbeat and uptime", async () => {
    expect((await h.call("GET", "/v1/liveness")).body).toEqual({ agents: [] });
    await h.desktop(owner, { erc8004AgentId: "7" });
    await h.services.liveness.probe("7");
    h.driver.healthy = false;
    await h.services.liveness.probe("7");
    const { agents } = (await h.call("GET", "/v1/liveness")).body;
    expect(agents).toMatchObject([{ erc8004AgentId: "7", uptime24h: { checks: 2, ratio: 0.5 } }]);
  });

  it("reports 24 hours of revenue, zero where there was none", async () => {
    const hourly = async () => (await h.call("GET", "/v1/stats")).body.revenue.hourly as { usd: string; payments: number }[];
    const before = await hourly();
    expect(before).toHaveLength(24);
    expect(before.every((row) => Number(row.usd) === 0 && row.payments === 0)).toBe(true);
    await pay("/v1/desktops");
    expect((await hourly()).reduce((n, row) => n + Number(row.usd), 0)).toBeCloseTo(0.1);
  });

  it("lets the dashboard sign in under its own domain, and no other site", async () => {
    const challenge = (origin?: string) =>
      h.call("POST", "/v1/auth/challenge", { body: { wallet: owner.address }, headers: origin ? { origin } : {} });
    const { message } = (await challenge("http://localhost:3000")).body;
    expect(message).toMatch(/^localhost:3000 wants you/);
    const signature = await owner.account.signMessage({ message });
    expect((await h.call("POST", "/v1/auth/token", { body: { message, signature } })).status).toBe(200);
    expect((await challenge("https://evil.example")).body.message).toMatch(/^localhost:8402 wants you/);
  });
});
