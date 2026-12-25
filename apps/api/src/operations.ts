import type { PaymentPayload } from "@x402/core/types";
import type { Address } from "viem";
import type { z } from "zod";
import type { Identity } from "./auth.ts";
import { desktopView, snapshotView, type inputs } from "./http/schemas.ts";
import { usd } from "./pricing.ts";
import type { Services } from "./services.ts";

/** What REST and MCP share beyond the services: response shapes. */
export function createOperations(services: Services) {
  const { config, desktops, auth, events, pricing } = services;
  return {
    async create(
      input: z.output<typeof inputs.create>,
      identity: Identity | undefined,
      payment?: PaymentPayload,
    ) {
      const { value, settlement } = await desktops.create(input, identity, payment);
      return {
        settlement,
        body: {
          desktop: desktopView(value),
          // The payment proved who owns the wallet, so no separate login is needed.
          auth: identity ? null : auth.accessToken(value.ownerWallet as Address),
          webhookSecret: value.webhookUrl ? events.webhookSecret(value.id) : null,
        },
      };
    },

    async renew(
      desktopId: string,
      input: z.output<typeof inputs.renew>,
      identity: Identity | undefined,
      payment?: PaymentPayload,
    ) {
      const { value, settlement } = await desktops.renew(desktopId, input, identity, payment);
      return { settlement, body: { desktop: desktopView(value) } };
    },

    async list(identity: Identity | undefined, erc8004AgentId?: string) {
      const rows = await desktops.list(identity, erc8004AgentId);
      return { desktops: rows.map(desktopView) };
    },

    async snapshot(desktopId: string, identity: Identity | undefined) {
      return { snapshot: snapshotView(await desktops.snapshot(desktopId, identity)) };
    },

    async restore(desktopId: string, snapshotId: string, identity: Identity | undefined) {
      const { desktop, safetySnapshot } = await desktops.restore(desktopId, snapshotId, identity);
      return {
        desktop: desktopView(desktop),
        safetySnapshot: safetySnapshot && snapshotView(safetySnapshot),
      };
    },

    async pricing(wallet?: Address) {
      const list = pricing.terms();
      const quotes = await pricing.quoteAll(list.hourlyUsdMicros);
      const describe = (terms: typeof list) => ({
        discountPercent: terms.discountBps / 100,
        hourlyUsd: usd(terms.hourlyUsdMicros),
        maxDesktops: terms.maxDesktops,
      });
      return {
        chainId: config.chainId,
        paymentRequired: config.enforcePayment,
        payTo: config.payTo ?? null,
        hourlyUsd: usd(list.hourlyUsdMicros),
        /** Live amounts of each token for one hour at list price. */
        tokens: quotes.map(({ token, amount }) => ({
          symbol: token.symbol,
          address: token.address,
          decimals: token.decimals,
          hourlyAmount: amount.toString(),
        })),
        holderDiscounts: {
          token: "$CLACK",
          tokenAddress: config.protocolToken ?? null,
          staking: false,
          tiers: [
            { minBalance: 0, ...describe(list) },
            ...config.tiers.map((tier) => ({
              minBalance: tier.minTokens,
              ...describe(pricing.terms(tier)),
            })),
          ],
        },
        wallet: wallet ? { address: wallet, ...describe(await pricing.termsFor(wallet)) } : null,
      };
    },
  };
}
export type Operations = ReturnType<typeof createOperations>;
