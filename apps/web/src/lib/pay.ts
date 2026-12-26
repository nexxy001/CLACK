import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { ApiFailure, read } from "./api.ts";

export type PaymentSigner = ConstructorParameters<typeof ExactEvmScheme>[0];

/**
 * Sends a request and, if the API answers 402, signs its USDC quote and repeats
 * it. The dashboard only pays the network and price it has shown.
 */
export async function payable<T>(options: {
  request: (headers: Record<string, string>) => Promise<Response>;
  signer: () => Promise<PaymentSigner>;
  chainId: number;
  /** List price in millionths of a USDC. */
  maxAmount: bigint;
}): Promise<T> {
  const first = await options.request({});
  const header = first.headers.get("payment-required");
  if (first.status !== 402 || !header) return read<T>(first);

  const quote = decodePaymentRequiredHeader(header);
  const network = `eip155:${options.chainId}` as const;
  const accepts = quote.accepts.filter(
    (offer) =>
      offer.network === network &&
      offer.extra?.["symbol"] === "USDC" &&
      BigInt(offer.amount) <= options.maxAmount,
  );
  if (accepts.length === 0) throw new ApiFailure(402, "quote_refused", "The quote is higher than the shown price");
  const client = new x402Client().register(network, new ExactEvmScheme(await options.signer()));
  const payment = await client.createPaymentPayload({ ...quote, accepts });
  const paid = await options.request({ "payment-signature": encodePaymentSignatureHeader(payment) });
  const again = paid.status === 402 ? paid.headers.get("payment-required") : null;
  if (again) throw new ApiFailure(402, "payment_refused", `The payment was refused: ${decodePaymentRequiredHeader(again).error}`);
  return read<T>(paid);
}
