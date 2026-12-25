import { decodePaymentResponseHeader } from "@x402/core/http";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { desktops, payments } from "../src/db/schema.ts";
import { CLACK, NVDAC, setup, TREASURY, type Harness, type Wallet } from "./harness.ts";
import { header, quote, sign } from "./pay.ts";

let h: Harness;
let payer: Wallet;
const URL = "/v1/desktops";
beforeEach(async () => {
  h = await setup({ X402_ENFORCE: "true", NVDAC_ADDRESS: NVDAC });
  payer = h.wallet();
});
const payment = async (n = 0) => (await h.db.select().from(payments))[n];
const pay = async (body: object = {}, wallet = payer) => {
  const signed = await sign(await quote(h, URL, body), wallet);
  return { signed, response: await h.call("POST", URL, { body, headers: header(signed) }) };
};

describe("x402 rental", () => {
  it("quotes every token without starting anything", async () => {
    const required = await quote(h, URL, {});
    expect(required.x402Version).toBe(2);
    expect(required.accepts).toMatchObject([
      { scheme: "exact", network: "eip155:84532", amount: "100000", payTo: h.config.payTo, extra: { name: "USDC", version: "2" } },
      { asset: h.config.swapTokens[0]?.address, amount: String(10n ** 15n), extra: { assetTransferMethod: "permit2" } },
    ]);
    expect(await h.db.select().from(desktops)).toEqual([]);
  });

  it("sells an hour to the paying wallet and records the receipt", async () => {
    const { response } = await pay();
    expect(response.status).toBe(201);
    expect(response.body.desktop).toMatchObject({ status: "running", ownerWallet: payer.address });
    const settlement = decodePaymentResponseHeader(response.headers["payment-response"] as string);
    expect(await payment()).toMatchObject({
      status: "settled", payer: payer.address, amount: "100000", blockNumber: 123, txHash: settlement.transaction,
    });
    expect(h.chain.checked[0]).toMatchObject({ from: payer.address, amount: 100_000n });
    expect(h.chain.checked[0]?.to.toLowerCase()).toBe(TREASURY.toLowerCase());
    // The returned token works, so a paying agent needs no separate login.
    const headers = { authorization: `Bearer ${response.body.auth.accessToken}` };
    expect((await h.call("GET", URL, { headers })).body.desktops).toHaveLength(1);
  });

  it("takes a tokenized stock through Permit2 at its live price", async () => {
    const { signed, response } = await pay({ paymentToken: "NVDAc" });
    expect(signed.payload).toHaveProperty("permit2Authorization");
    expect(response.status).toBe(201);
    expect(await payment()).toMatchObject({
      tokenSymbol: "NVDAc", amount: String(10n ** 15n), usdMicros: 100_000, payer: payer.address,
    });
  });

  it("applies the holder discount to the wallet that pays", async () => {
    h.chain.balances.set(payer.address, 100_000n * 10n ** 18n);
    const body = { payerWallet: payer.address };
    expect((await quote(h, URL, body)).accepts[0]?.amount).toBe("75000");
    expect((await pay(body)).response.status).toBe(201);
    expect(await payment()).toMatchObject({ amount: "75000", discountBps: 2500 });
  });

  it("refuses a discounted quote paid by another wallet", async () => {
    h.chain.balances.set(payer.address, 100_000n * 10n ** 18n);
    const { response } = await pay({ payerWallet: payer.address }, h.wallet());
    expect(response.status).toBe(402);
    expect(response.body.error.message).toMatch(/different wallet/);
    expect(h.facilitator.settled).toBe(0);
  });

  it("accepts one signature only once, even in parallel", async () => {
    const signed = await sign(await quote(h, URL, {}), payer);
    const responses = await Promise.all(
      [1, 2, 3].map(() => h.call("POST", URL, { body: {}, headers: header(signed) })),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(h.facilitator.settled).toBe(1);
  });

  it("rejects forged, tampered and expired quotes", async () => {
    const signed = await sign(await quote(h, URL, {}), payer);
    const forged = structuredClone(signed);
    (forged.accepted.extra as Record<string, unknown>)["clackQuote"] = "e30.AAAA";
    expect((await h.call("POST", URL, { headers: header(forged) })).body.error.message).toMatch(/not issued/);

    // Claiming a lower price changes nothing: terms come from the sealed quote.
    let checked: unknown;
    h.facilitator.verify = async (...args: unknown[]) => {
      checked = args[1];
      return { isValid: false, invalidReason: "amount_mismatch" };
    };
    const cheap = structuredClone(signed);
    cheap.accepted.amount = "1";
    expect((await h.call("POST", URL, { headers: header(cheap) })).status).toBe(402);
    expect(checked).toMatchObject({ amount: "100000" });

    const now = Date.now;
    Date.now = () => now() + 6 * 60_000;
    try {
      expect((await h.call("POST", URL, { headers: header(signed) })).body.error.message).toMatch(/expired/);
    } finally {
      Date.now = now;
    }
    expect((await h.call("POST", URL, { headers: { "payment-signature": "%%%" } })).status).toBe(400);
  });

  it("does not charge when the desktop cannot start", async () => {
    h.driver.failCreate = true;
    const { response } = await pay();
    expect(response.status).toBe(503);
    expect(h.facilitator.settled).toBe(0);
    expect(await payment()).toMatchObject({ status: "canceled" });
  });

  it("removes the desktop when settlement fails", async () => {
    h.facilitator.settleResult = { success: false, errorReason: "insufficient_funds" };
    const { response } = await pay();
    expect(response.status).toBe(402);
    expect(h.driver.data.size).toBe(0);
    expect(await payment()).toMatchObject({ status: "failed", error: "insufficient_funds" });
  });

  it("does not believe a facilitator whose transaction holds no transfer", async () => {
    h.chain.transfer = { status: "mismatch" };
    const { response } = await pay();
    expect(response.status).toBe(402);
    expect(h.driver.data.size).toBe(0);
    expect((await h.call("GET", "/v1/receipts")).body.rentals).toEqual([]);
  });

  it("retries a settlement once, then reports an unknown outcome", async () => {
    h.facilitator.settleThrows = 1;
    expect((await pay()).response.status).toBe(201);
    h.facilitator.settleThrows = 2;
    const { response } = await pay();
    expect(response.status).toBe(502);
    expect(response.body.error.code).toBe("settlement_unknown");
  });

  it("publishes a payment only after Base confirms it", async () => {
    h.chain.transfer = { status: "pending" };
    expect((await pay()).response.status).toBe(201);
    expect((await h.call("GET", "/v1/stats")).body).toMatchObject({ activeDesktops: 1, totalBilledHours: 0 });
    h.chain.transfer = { status: "confirmed", blockNumber: 7 };
    await h.services.payments.confirmPending();
    expect((await h.call("GET", "/v1/stats")).body).toMatchObject({
      totalBilledHours: 1, revenue: { usd: "0.10", byToken: { USDC: "0.1", NVDAc: "0", ANTc: "0" } },
    });
    expect((await h.call("GET", "/v1/receipts")).body.rentals).toMatchObject([
      { blockNumber: 7, explorerUrl: expect.stringMatching(/^https:\/\/sepolia\.basescan\.org\/tx\/0x/) },
    ]);
  });

  it("stops selling at the wallet's and the host's limit, before payment", async () => {
    await h.desktop(payer);
    await h.desktop(payer);
    const verified = h.facilitator.verified;
    expect((await h.call("POST", URL, { body: { payerWallet: payer.address } })).body.error.code).toBe("desktop_limit");
    h.config.maxActiveDesktops = 2;
    expect((await h.call("POST", URL, { body: {} })).body.error.code).toBe("at_capacity");
    expect(h.facilitator.verified).toBe(verified);
  });
});

describe("x402 renewal", () => {
  it("extends from the current expiry, paid by the owner without a login", async () => {
    const id = await h.desktop(payer);
    const before = (await h.services.desktops.get(id)).leaseExpiresAt as Date;
    const url = `${URL}/${id}/renew`;
    const body = { payerWallet: payer.address };
    const signed = await sign(await quote(h, url, body), payer);
    const response = await h.call("POST", url, { body, headers: header(signed) });
    expect(response.status).toBe(200);
    expect(Date.parse(response.body.desktop.leaseExpiresAt)).toBe(before.getTime() + 3_600_000);
  });

  it("does not accept a payment meant for another desktop", async () => {
    const [a, b] = [await h.desktop(payer), await h.desktop(payer)];
    const signed = await sign(await quote(h, `${URL}/${a}/renew`, { payerWallet: payer.address }), payer);
    const response = await h.call("POST", `${URL}/${b}/renew`, { headers: header(signed) });
    expect(response.status).toBe(402);
    expect(response.body.error.message).toMatch(/something else/);
    expect(h.facilitator.settled).toBe(0);
  });

  it("leaves the lease alone when payment fails", async () => {
    const id = await h.desktop(payer);
    const [before] = await h.db.select().from(desktops).where(eq(desktops.id, id));
    h.facilitator.invalidReason = "insufficient_funds";
    const url = `${URL}/${id}/renew`;
    const signed = await sign(await quote(h, url, { payerWallet: payer.address }), payer);
    expect((await h.call("POST", url, { headers: header(signed) })).status).toBe(402);
    expect((await h.services.desktops.get(id)).leaseExpiresAt).toEqual(before?.leaseExpiresAt);
  });
});

describe("GET /v1/pricing", () => {
  it("lists live prices and tiers, and a wallet's own terms", async () => {
    h.chain.balances.set(payer.address, 10_000n * 10n ** 18n);
    const { body } = await h.call("GET", `/v1/pricing?wallet=${payer.address}`);
    expect(body).toMatchObject({
      hourlyUsd: "0.10",
      tokens: [{ symbol: "USDC", hourlyAmount: "100000" }, { symbol: "NVDAc" }],
      holderDiscounts: { staking: false, tiers: [{ hourlyUsd: "0.10" }, { hourlyUsd: "0.09" }, { hourlyUsd: "0.075" }, { hourlyUsd: "0.05" }] },
      wallet: { discountPercent: 10, hourlyUsd: "0.09", maxDesktops: 3 },
    });
    expect(body.holderDiscounts.tokenAddress.toLowerCase()).toBe(CLACK.toLowerCase());
  });
});
