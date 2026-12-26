import type { RuntimeDriver } from "@clack/desktop-runtime";
import { AuthService } from "./auth.ts";
import { BaseChain, type Chain } from "./chain.ts";
import type { ApiConfig } from "./config.ts";
import type { Database } from "./db/client.ts";
import { DesktopService } from "./desktops.ts";
import { createFacilitator, type Facilitator } from "./facilitator.ts";
import { LeaseWorker } from "./leases.ts";
import { LivenessService } from "./liveness.ts";
import { MarginService } from "./margins.ts";
import { PaymentService } from "./payments.ts";
import { PricingService, type QuoteAdapter } from "./pricing.ts";
import { BaseBillingRegistry, RegistryService, type BillingRegistry } from "./registry.ts";
import { Signer } from "./signing.ts";
import { StatsService } from "./stats.ts";
import { TakeoverService } from "./takeover.ts";
import { BaseTreasuryWallet, type TreasuryWallet } from "./treasury.ts";
import { EventService } from "./webhooks.ts";

export type Services = ReturnType<typeof createServices>;

/** Wires the control plane together. Tests pass their own chain and facilitator. */
export function createServices(options: {
  config: ApiConfig;
  db: Database;
  driver: RuntimeDriver;
  chain?: Chain;
  facilitator?: Facilitator;
  quotes?: QuoteAdapter;
  treasury?: TreasuryWallet;
  registry?: BillingRegistry;
}) {
  const { config, db, driver } = options;
  const chain = options.chain ?? new BaseChain(config);
  const facilitator = options.facilitator ?? createFacilitator(config);
  const signer = new Signer(config.apiSecret);
  const events = new EventService({ db, config, signer });
  const auth = new AuthService({ config, db, chain, signer });
  const pricing = new PricingService({
    config,
    chain,
    ...(options.quotes ? { quotes: options.quotes } : {}),
  });
  const payments = new PaymentService({ config, db, chain, pricing, facilitator, signer });
  const takeover = new TakeoverService({ db, events });
  const desktops = new DesktopService({
    config, db, driver, chain, pricing, payments, takeover, events, auth,
  });
  const leases = new LeaseWorker({ db, driver, desktops, archiveAfterMs: config.archiveAfterMs });
  const liveness = new LivenessService({ config, db, driver });
  const { treasuryKey, burnRouter } = config;
  const wallet =
    options.treasury ??
    (treasuryKey && burnRouter
      ? new BaseTreasuryWallet({ config, key: treasuryKey, router: burnRouter })
      : undefined);
  const margins = new MarginService({ config, db, wallet });
  const { registryKey, billingRegistry } = config;
  const registry = new RegistryService({
    config,
    db,
    registry:
      options.registry ??
      (registryKey && billingRegistry
        ? new BaseBillingRegistry({ config, key: registryKey, registry: billingRegistry })
        : undefined),
  });
  const stats = new StatsService({ config, db, chain });
  return { config, db, chain, signer, events, auth, pricing, payments, takeover, desktops, leases, liveness, stats, margins, registry };
}
