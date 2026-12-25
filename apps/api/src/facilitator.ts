import { x402Facilitator } from "@x402/core/facilitator";
import { HTTPFacilitatorClient, type FacilitatorClient } from "@x402/core/server";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { registerExactEvmScheme } from "@x402/evm/exact/facilitator";
import { createWalletClient, http, publicActions } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import type { ApiConfig } from "./config.ts";

export type Facilitator = Pick<FacilitatorClient, "verify" | "settle">;

/** Settles through a remote facilitator, or in-process with our own gas wallet. */
export function createFacilitator(config: ApiConfig): Facilitator {
  if (!config.facilitatorKey) {
    const headers: Record<string, string> = config.facilitatorApiKey
      ? { authorization: `Bearer ${config.facilitatorApiKey}` }
      : {};
    return new HTTPFacilitatorClient({
      url: config.facilitatorUrl,
      timeoutMs: 60_000,
      createAuthHeaders: async () => ({ verify: headers, settle: headers, supported: headers }),
    });
  }
  const account = privateKeyToAccount(config.facilitatorKey);
  const client = createWalletClient({
    account,
    chain: config.chainId === base.id ? base : baseSepolia,
    transport: http(config.rpcUrl, { timeout: 15_000 }),
  }).extend(publicActions);
  const signer = toFacilitatorEvmSigner(
    // viem's generics are narrower than the structural type x402 declares.
    { ...client, address: account.address } as unknown as Parameters<typeof toFacilitatorEvmSigner>[0],
    { confirmationTimeoutMs: 45_000 },
  );
  const facilitator = new x402Facilitator();
  registerExactEvmScheme(facilitator, {
    signer: signer as Parameters<typeof registerExactEvmScheme>[1]["signer"],
    networks: `eip155:${config.chainId}`,
  });
  return facilitator;
}
