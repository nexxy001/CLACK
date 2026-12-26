import { asc } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { marginForwards, payments } from "../src/db/schema.ts";
import { marginOf } from "../src/margins.ts";
import { ROUTER, setup, TREASURY, type Harness } from "./harness.ts";
import { header, quote, sign } from "./pay.ts";

const ENV = { FEE_BURN_ROUTER_ADDRESS: ROUTER, MARGIN_FORWARD_MIN_USD: "0", X402_ENFORCE: "true" };
let h: Harness;
beforeEach(async () => {
  h = await setup(ENV);
});
const forward = () => h.services.margins.forward();
const forwards = () => h.db.select().from(marginForwards).orderBy(asc(marginForwards.createdAt));
const stats = async () => (await h.call("GET", "/v1/stats")).body.protocolMargin;

let n = 0;
/** A confirmed payment of `margin` units out of `amount`. */
const paid = (values: Partial<typeof payments.$inferInsert> = {}) => {
  const id = `${++n}`;
  return h.db.insert(payments).values({
    kind: "create", payer: "0x1", chainId: 84532, tokenSymbol: "USDC", tokenAddress: h.config.usdc.toLowerCase(),
    tokenDecimals: 6, amount: "100000", usdMicros: 100_000, discountBps: 0, hours: 1,
    payTo: TREASURY.toLowerCase(), marginAmount: "25000", authorizationId: id, status: "settled",
    txHash: `0x${id}`, blockNumber: 1, settledAt: new Date(), ...values,
  });
};

describe("protocol margin", () => {
  it("rounds down, so the treasury never forwards more than its share", () => {
    expect(marginOf(100_000n, 2500)).toBe(25_000n);
    expect(marginOf(3n, 2500)).toBe(0n);
    expect(marginOf(99_999n, 2500)).toBe(24_999n);
    expect(marginOf(100_000n, 0)).toBe(0n);
    expect(marginOf(100_000n, 10_000)).toBe(100_000n);
  });

  it("takes rent into the treasury and forwards 25% to the router", async () => {
    const payer = h.wallet();
    const signed = await sign(await quote(h, "/v1/desktops", {}), payer);
    expect(signed.accepted.payTo.toLowerCase()).toBe(TREASURY.toLowerCase());
    expect((await h.call("POST", "/v1/desktops", { body: {}, headers: header(signed) })).status).toBe(201);
    expect(await stats()).toMatchObject({ percent: 25, forwarded: { USDC: "0" }, due: { USDC: "0.025" } });

    await forward();
    expect(h.treasury.signed).toEqual([{ token: h.config.usdc.toLowerCase(), amount: 25_000n }]);
    expect(await stats()).toMatchObject({ forwarded: { USDC: "0.025" }, due: { USDC: "0" } });
    const [row] = await forwards();
    expect((await h.call("GET", "/v1/receipts")).body.marginForwards).toMatchObject([
      { token: "USDC", amount: "0.025", router: ROUTER.toLowerCase(), txHash: row?.txHash },
    ]);
    await forward(); // Nothing left to do.
    expect(h.treasury.sent).toHaveLength(1);
  });

  it("uses the configured share, fixed when the payment was made", async () => {
    h = await setup({ ...ENV, PROTOCOL_MARGIN_BPS: "4000" });
    const signed = await sign(await quote(h, "/v1/desktops", {}), h.wallet());
    await h.call("POST", "/v1/desktops", { body: {}, headers: header(signed) });
    h.config.marginBps = 1000;
    await forward();
    expect(h.treasury.signed[0]?.amount).toBe(40_000n);
  });

  it("sends one batch per token", async () => {
    await paid();
    await paid({ marginAmount: "10000" });
    await paid({ tokenSymbol: "NVDAc", tokenAddress: "0xdd", tokenDecimals: 18, marginAmount: "7" });
    await forward();
    expect(h.treasury.signed.map((s) => s.amount).sort()).toEqual([35_000n, 7n]);
  });

  it("leaves out payments that are unconfirmed, failed or not in this treasury", async () => {
    await paid({ blockNumber: null });
    await paid({ status: "failed" });
    await paid({ chainId: 8453 });
    await paid({ payTo: "0xother" });
    await paid({ marginAmount: "0" });
    await forward();
    expect(h.treasury.signed).toEqual([]);
  });

  it("waits until enough has built up to be worth the gas", async () => {
    h.config.marginForwardMinMicros = 50_000;
    await paid(); // 2.5 cents of margin.
    await forward();
    expect(h.treasury.signed).toEqual([]);
    await paid();
    await forward();
    expect(h.treasury.signed[0]?.amount).toBe(50_000n);
  });

  it("records margins as due until there is a router", async () => {
    await paid();
    h.config.burnRouter = undefined;
    await forward();
    expect(h.treasury.signed).toEqual([]);
    expect((await stats()).due.USDC).toBe("0.025");
    h.config.burnRouter = ROUTER;
    await forward();
    expect(h.treasury.signed).toHaveLength(1);
  });
});

describe("a forward that is interrupted", () => {
  it("is stored before it is sent, and resent unchanged after a crash", async () => {
    await paid();
    let storedFirst: Promise<number> | undefined;
    h.treasury.onSend = () => (storedFirst ??= forwards().then((rows) => rows.length));
    h.treasury.result = "pending"; // The process dies before it hears back.
    await forward();
    expect(await storedFirst).toBe(1);

    await paid(); // New margin must not be mixed into the old forward.
    await forward();
    expect(h.treasury.signed).toHaveLength(1);
    expect(new Set(h.treasury.sent).size).toBe(1);
    expect(h.treasury.sent.length).toBeGreaterThan(1);

    h.treasury.result = "confirmed";
    await forward();
    expect(h.treasury.signed.map((s) => s.amount)).toEqual([25_000n, 25_000n]);
    expect((await stats()).forwarded.USDC).toBe("0.05");
  });

  it.each(["reverted", "replaced"] as const)("is due again when it was %s", async (result) => {
    await paid();
    h.treasury.result = result;
    await expect(forward()).rejects.toThrow(result);
    expect(await stats()).toMatchObject({ forwarded: { USDC: "0" }, due: { USDC: "0.025" } });
    h.treasury.result = "confirmed";
    await forward();
    expect((await forwards()).map((f) => f.status)).toEqual([result, "confirmed"]);
    expect(await stats()).toMatchObject({ forwarded: { USDC: "0.025" }, due: { USDC: "0" } });
  });

  it("claims nothing when the treasury cannot pay", async () => {
    await paid();
    h.treasury.failSign = true;
    await expect(forward()).rejects.toThrow("insufficient balance");
    expect(await forwards()).toEqual([]);
    expect((await stats()).due.USDC).toBe("0.025");
  });
});
