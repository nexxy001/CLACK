import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import type { Harness, Wallet } from "./harness.ts";

/** Signs a quote the way any x402 client would. */
export async function sign(quote: PaymentRequired, wallet: Wallet): Promise<PaymentPayload> {
  const client = new x402Client().setSpendControls({ allowedAssets: true }).register("eip155:*", new ExactEvmScheme(wallet.account));
  return client.createPaymentPayload(quote);
}
export const header = (payment: PaymentPayload) => ({
  "payment-signature": encodePaymentSignatureHeader(payment),
});

export async function quote(h: Harness, url: string, body: object): Promise<PaymentRequired> {
  const response = await h.call("POST", url, { body });
  if (response.status !== 402) throw new Error(`expected 402, got ${response.status}: ${response.text}`);
  return decodePaymentRequiredHeader(response.headers["payment-required"] as string);
}
