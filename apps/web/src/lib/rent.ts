import { call, read, send, type Desktop, type Pricing } from "./api.ts";
import { payable } from "./pay.ts";
import type { Session } from "./session.ts";
import { paymentSigner } from "./wallet.ts";

/** Rents a new desktop, or renews one, for an hour. Pays in USDC if the API asks. */
export async function rentHour(api: string, session: Session, pricing: Pricing, desktopId?: string): Promise<Desktop> {
  const path = desktopId ? `/v1/desktops/${desktopId}/renew` : "/v1/desktops";
  const request = (headers: Record<string, string>) =>
    send(api, path, { method: "POST", token: session.accessToken, headers, body: { paymentToken: "USDC" } });
  if (!pricing.paymentRequired) return (await read<{ desktop: Desktop }>(await request({}))).desktop;
  const usdc = pricing.tokens.find((token) => token.symbol === "USDC");
  const { desktop } = await payable<{ desktop: Desktop }>({
    request,
    signer: () => paymentSigner(session, pricing.chainId),
    chainId: pricing.chainId,
    maxAmount: BigInt(usdc?.hourlyAmount ?? 0),
  });
  return desktop;
}

export const fetchPricing = (api: string) => call<Pricing>(api, "/v1/pricing");
