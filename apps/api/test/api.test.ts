import http from "node:http";
import type { AddressInfo } from "node:net";
import { verifyTypedData } from "viem";
import { describe, expect, it } from "vitest";
import { payments } from "../src/db/schema.ts";
import { assertWebhookUrl, isPublicAddress, webhookSignature } from "../src/webhooks.ts";
import { desktopIdHash } from "../src/liveness.ts";
import { onCleanup, ROUTER, setup } from "./harness.ts";

describe("public endpoints", () => {
  it("report honest zeros when nothing has happened", async () => {
    const h = await setup();
    expect((await h.call("GET", "/health")).body.status).toBe("ok");
    expect((await h.call("GET", "/v1/stats")).body).toMatchObject({
      activeDesktops: 0, totalBilledHours: 0, totalPayments: 0,
      revenue: { usd: "0.00", byToken: { USDC: "0", NVDAc: "0", ANTc: "0" } },
      burn: { totalBurned: "0", burnTransactions: 0 },
    });
    expect((await h.call("GET", "/v1/receipts")).body).toMatchObject({ rentals: [], burns: [] });
    expect((await h.call("GET", "/v1/liveness/7")).status).toBe(404);
  });

  it("do not count free, failed or other-network payments as revenue", async () => {
    const h = await setup();
    const row = {
      kind: "create" as const, payer: "0x1", tokenSymbol: "USDC" as const, tokenAddress: "0x2", tokenDecimals: 6,
      amount: "100000", usdMicros: 100_000, discountBps: 0, hours: 1, payTo: "0x3", settledAt: new Date(),
    };
    await h.db.insert(payments).values([
      { ...row, chainId: 84532, authorizationId: "a", status: "failed", blockNumber: 1 },
      { ...row, chainId: 8453, authorizationId: "b", status: "settled", blockNumber: 1, txHash: "0xb" },
      { ...row, chainId: 84532, authorizationId: "c", status: "settled", txHash: "0xc" },
    ]);
    expect((await h.call("GET", "/v1/stats")).body.totalPayments).toBe(0);
  });

  it("index burns from Base once and add them up", async () => {
    const h = await setup({ FEE_BURN_ROUTER_ADDRESS: ROUTER });
    h.chain.burns = [
      { txHash: "0xaa", logIndex: 0, blockNumber: 100, amount: 5n * 10n ** 18n },
      { txHash: "0xbb", logIndex: 1, blockNumber: 4500, amount: 25n * 10n ** 17n },
      { txHash: "0xcc", logIndex: 1, blockNumber: 4999, amount: 1n }, // Too fresh to trust.
    ];
    await h.services.stats.indexBurns();
    await h.services.stats.indexBurns();
    expect((await h.call("GET", "/v1/stats")).body.burn).toMatchObject({ totalBurned: "7.5", burnTransactions: 2 });
    expect((await h.call("GET", "/v1/receipts")).body.burns.map((b: { txHash: string }) => b.txHash)).toEqual(["0xbb", "0xaa"]);
  });

  it("describe every route in OpenAPI 3.1 and llms.txt", async () => {
    const h = await setup();
    const { body } = await h.call("GET", "/openapi.json");
    expect(body.openapi).toBe("3.1.0");
    for (const path of [
      "/health", "/v1/pricing", "/v1/liveness", "/v1/liveness/{erc8004AgentId}", "/v1/stats", "/v1/receipts", "/v1/desktops",
      "/v1/desktops/{id}", "/v1/desktops/{id}/renew", "/v1/desktops/{id}/snapshot", "/v1/desktops/{id}/restore",
      "/v1/desktops/{id}/takeover",
      ...["screenshot", "click", "type", "key", "scroll", "shell"].map((a) => `/v1/desktops/{id}/actions/${a}`),
    ]) expect(Object.keys(body.paths)).toContain(path);
    expect(body.paths["/v1/desktops"].post.responses).toHaveProperty("402");
    expect((await h.call("GET", "/llms.txt")).text).toContain("/mcp");
  });
});

describe("login", () => {
  const login = async (h: Awaited<ReturnType<typeof setup>>, change = (m: string) => m) => {
    const { account } = h.wallet();
    const { body } = await h.call("POST", "/v1/auth/challenge", { body: { wallet: account.address } });
    const message = change(body.message);
    const signed = { message, signature: await account.signMessage({ message }) };
    return { signed, response: await h.call("POST", "/v1/auth/token", { body: signed }) };
  };

  it("exchanges a signed challenge for a token, once", async () => {
    const h = await setup();
    const { signed, response } = await login(h);
    const headers = { authorization: `Bearer ${response.body.accessToken}` };
    expect((await h.call("GET", "/v1/desktops", { headers })).status).toBe(200);
    expect((await h.call("POST", "/v1/auth/token", { body: signed })).status).toBe(401);
  });

  it("refuses other sites' messages, other wallets and forged tokens", async () => {
    const h = await setup();
    expect((await login(h, (m) => m.replaceAll("localhost:8402", "evil.example"))).response.status).toBe(401);
    expect((await login(h, (m) => m.replace(/0x\w{40}/, h.wallet().account.address))).response.status).toBe(401);
    const { accessToken } = h.wallet();
    for (const token of [`${accessToken}x`, accessToken.replace(/^./, "f"), "x", `a.${accessToken}`]) {
      const response = await h.call("GET", "/v1/desktops", { headers: { authorization: `Bearer ${token}` } });
      expect(response.status).toBe(401);
    }
    expect((await h.call("GET", "/v1/desktops")).status).toBe(401);
    expect((await h.call("POST", "/v1/desktops", { body: {} })).status).toBe(401);
  });
});

describe("ownership", () => {
  it("hides desktops and snapshots from other wallets", async () => {
    const h = await setup();
    const [owner, other] = [h.wallet(), h.wallet()];
    const id = await h.desktop(owner);
    const { body } = await h.call("POST", `/v1/desktops/${id}/snapshot`, { as: owner });
    const snapshotId = body.snapshot.id;
    const theirs = await h.desktop(other);
    const tries: ["GET" | "POST" | "DELETE", string, object?][] = [
      ["GET", `/v1/desktops/${id}`],
      ["DELETE", `/v1/desktops/${id}?wipe=true`],
      ["POST", `/v1/desktops/${id}/renew`, {}],
      ["POST", `/v1/desktops/${id}/snapshot`],
      ["GET", `/v1/desktops/${id}/snapshots`],
      ["GET", `/v1/desktops/${id}/events`],
      ["POST", `/v1/desktops/${id}/takeover`, { mode: "HUMAN_CONTROL" }],
      ["POST", `/v1/desktops/${id}/live-view`],
      ["POST", `/v1/desktops/${id}/actions/shell`, { command: "id" }],
      ["POST", `/v1/desktops/${theirs}/restore`, { snapshotId }],
      ["POST", "/v1/desktops", { snapshotId }],
      ["DELETE", `/v1/snapshots/${snapshotId}`],
    ];
    for (const [method, url, payload] of tries) {
      const response = await h.call(method, url, { as: other, ...(payload ? { body: payload } : {}) });
      expect(response.status, `${method} ${url}`).toBe(404);
    }
    expect(h.driver.running.has(id)).toBe(true);
  });

  it("only binds an ERC-8004 agent its wallet owns", async () => {
    const h = await setup();
    const owner = h.wallet();
    const create = () => h.call("POST", "/v1/desktops", { as: owner, body: { erc8004AgentId: "7" } });
    expect((await create()).body.error.code).toBe("agent_not_owned");
    h.chain.agents.set(7n, owner.address);
    expect((await create()).status).toBe(201);
  });

  it("wipes data and snapshots only when asked to", async () => {
    const h = await setup();
    const owner = h.wallet();
    const kept = await h.desktop(owner);
    const wiped = await h.desktop(owner);
    await h.call("POST", `/v1/desktops/${wiped}/snapshot`, { as: owner });
    const { body } = await h.call("DELETE", `/v1/desktops/${kept}`, { as: owner });
    await h.call("DELETE", `/v1/desktops/${wiped}?wipe=true`, { as: owner });
    expect([...h.driver.snapshots.keys()]).toEqual([body.snapshotId]);
    expect(h.driver.data.size).toBe(0);
  });
});

describe("liveness", () => {
  it("signs what it measured", async () => {
    const h = await setup();
    const id = await h.desktop(h.wallet(), { erc8004AgentId: "42" });
    const { body } = await h.call("GET", "/v1/liveness/42");
    expect(body).toMatchObject({ alive: true, uptime24h: { checks: 1, ratio: 1 } });
    const { signer, signature, domain, types, primaryType, message } = body.receipt;
    expect(message.desktopId).toBe(desktopIdHash(id));
    const check = (alive: boolean) =>
      verifyTypedData({ address: signer, signature, domain, types, primaryType, message: { ...message, alive } });
    expect(await check(true)).toBe(true);
    expect(await check(false)).toBe(false);
    // Cached, so the public cannot flood desktops with probes.
    h.driver.healthy = false;
    expect((await h.call("GET", "/v1/liveness/42")).body.alive).toBe(true);
    expect(await h.services.liveness.probe("42")).toMatchObject({ alive: false, uptime24h: { checks: 2, ratio: 0.5 } });
  });
});

describe("webhooks", () => {
  it("deliver a signed control.returned event, retrying until accepted", async () => {
    const received: { body: string; signature: string }[] = [];
    let status = 500;
    const server = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        received.push({ body, signature: String(request.headers["x-clack-signature"]) });
        response.writeHead(status).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onCleanup(async () => server.close());
    const webhookUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;

    const h = await setup();
    const owner = h.wallet();
    const created = await h.call("POST", "/v1/desktops", { as: owner, body: { webhookUrl } });
    const { id } = created.body.desktop;
    await h.services.takeover.take(id, "human");
    await expect.poll(() => received.length).toBe(1);
    await h.services.events.deliverDue();
    expect(received).toHaveLength(1); // Waiting for its retry time.
    status = 200;
    await h.services.takeover.handBack(id, "human");
    await expect.poll(() => received.length).toBe(2);
    const last = received[1] as (typeof received)[0];
    expect(JSON.parse(last.body)).toMatchObject({ type: "control.returned", desktopId: id, data: { by: "human" } });
    const [, t, v1] = /^t=(\d+),v1=(.+)$/.exec(last.signature) ?? [];
    expect(v1).toBe(webhookSignature(created.body.webhookSecret, `${t}.${last.body}`));
    await h.services.events.deliverDue();
  });

  it("never reach internal addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.17.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
      "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::"])
      expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ["1.1.1.1", "2606:4700:4700::1111"]) expect(isPublicAddress(ip), ip).toBe(true);
    const strict = { webhookAllowPrivate: false };
    for (const url of ["http://example.com", "https://127.0.0.1/", "https://[::1]/", "https://2130706433/", "https://a@example.com"])
      expect(() => assertWebhookUrl(url, strict), url).toThrow(/public https/);
    expect(() => assertWebhookUrl("https://example.com/hook", strict)).not.toThrow();
  });

  it("refuse a public name that resolves to an internal address", async () => {
    const h = await setup({ WEBHOOK_ALLOW_PRIVATE: "false" });
    let hits = 0;
    const server = http.createServer((_q, r) => (hits++, r.end()));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    onCleanup(async () => server.close());
    const webhookUrl = `http://localhost:${(server.address() as AddressInfo).port}/`;
    const id = await h.desktop(h.wallet(), { webhookUrl });
    await h.services.takeover.take(id, "human");
    await h.services.events.deliverDue();
    expect(hits).toBe(0);
  });
});
