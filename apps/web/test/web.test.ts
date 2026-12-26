import { decodePaymentSignatureHeader, encodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import { ago, dollars, remaining, tokens } from "../src/lib/format.ts";
import { payable } from "../src/lib/pay.ts";
import { parseSession, sessionFromToken } from "../src/lib/session.ts";

describe("numbers", () => {
  it("shows zero as zero and never hides small amounts", () => {
    expect(dollars("0")).toBe("$0.00");
    expect(dollars("0.075")).toBe("$0.075");
    expect(tokens("0")).toBe("0");
    expect(tokens("0.000000000000000001")).toBe("<0.0001");
    expect(tokens("0.0")).toBe("0");
  });
  it("keeps large token amounts exact", () => {
    expect(tokens("123456789012345678901.5")).toBe("123,456,789,012,345,678,901.5");
  });
  it("counts a lease down to its end", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(remaining("2026-01-01T01:04:09Z", now)).toBe("1 hr 4 min");
    expect(remaining("2026-01-01T00:58:30Z", now)).toBe("58 min");
    expect(remaining("2026-01-01T00:04:32Z", now)).toBe("4 min 32 sec");
    expect(remaining("2026-01-01T00:00:09Z", now)).toBe("9 sec");
    expect(remaining("2026-01-01T00:00:00Z", now)).toBeUndefined();
    expect(remaining(null, now)).toBeUndefined();
    expect(ago("2025-12-31T22:00:00Z", now)).toBe("2 hr ago");
    expect(ago("2025-12-31T23:56:00Z", now)).toBe("4 min ago");
    expect(ago("2026-01-01T00:00:01Z", now)).toBe("just now");
  });
});

describe("session", () => {
  const token = (claims: object) => `${btoa(JSON.stringify(claims)).replaceAll("=", "")}.signature`;
  it("reads whose access token was pasted", () => {
    const exp = Date.now() + 60_000;
    expect(sessionFromToken(` ${token({ sub: "0xabc", exp })}\n`)).toMatchObject({ wallet: "0xabc" });
  });
  it("refuses live-view tickets and other text", () => {
    expect(() => sessionFromToken(token({ sub: "0xabc", exp: 1, desktopId: "d" }))).toThrow(/not a CLACK/);
    expect(() => sessionFromToken("hello")).toThrow(/not a CLACK/);
  });
  it("forgets expired logins", () => {
    expect(parseSession(JSON.stringify({ expiresAt: "2020-01-01T00:00:00Z" }))).toBeUndefined();
    expect(parseSession("{broken")).toBeUndefined();
  });
});

describe("paying", () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const offer = (values: object = {}) => ({
    scheme: "exact", network: "eip155:84532", amount: "100000", payTo: account.address, maxTimeoutSeconds: 600,
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    extra: { name: "USDC", version: "2", symbol: "USDC", clackQuote: "sealed" }, ...values,
  });
  const quoted = (offers: object[], error = "Payment required") =>
    new Response("{}", {
      status: 402,
      headers: {
        "payment-required": encodePaymentRequiredHeader({
          x402Version: 2, error, resource: { url: "https://x", description: "", mimeType: "" }, accepts: offers,
        } as unknown as PaymentRequired),
      },
    });
  const pay = (...answers: Response[]) => {
    const request = vi.fn(async (_headers: Record<string, string>) => answers.shift() as Response);
    const signer = vi.fn(async () => account);
    return { request, signer, result: payable({ request, signer, chainId: 84532, maxAmount: 100_000n }) };
  };

  it("signs the USDC quote and returns the answer", async () => {
    const { request, result } = pay(quoted([offer()]), Response.json({ desktop: 1 }));
    await expect(result).resolves.toEqual({ desktop: 1 });
    const sent = decodePaymentSignatureHeader(request.mock.calls[1]?.[0]["payment-signature"] as string);
    expect(sent.accepted).toMatchObject({ amount: "100000", extra: { clackQuote: "sealed" } });
    expect(sent.payload).toMatchObject({ authorization: { from: account.address, value: "100000" } });
  });
  it("does not open the wallet when nothing has to be paid", async () => {
    const { signer, result } = pay(Response.json({ ok: true }));
    await result;
    expect(signer).not.toHaveBeenCalled();
  });
  it.each([
    ["a higher price than shown", { amount: "100001" }],
    ["another network", { network: "eip155:8453" }],
    ["another token", { extra: { symbol: "NVDAc" } }],
  ])("does not sign for %s", async (_name, values) => {
    const { signer, result } = pay(quoted([offer(values)]));
    await expect(result).rejects.toThrow(/higher than the shown price/);
    expect(signer).not.toHaveBeenCalled();
  });
  it("reports why a payment was refused, and does not try again", async () => {
    const { request, result } = pay(quoted([offer()]), quoted([offer()], "insufficient_funds"));
    await expect(result).rejects.toThrow(/insufficient_funds/);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
