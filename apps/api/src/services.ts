import type { RuntimeDriver } from "@clack/desktop-runtime";
import { AuthService } from "./auth.ts";
import { BaseChain, type Chain } from "./chain.ts";
import type { ApiConfig } from "./config.ts";
import type { Database } from "./db/client.ts";
import { DesktopService } from "./desktops.ts";
import { createFacilitator, type Facilitator } from "./facilitator.ts";
import { LeaseWorker } from "./leases.ts";
import { LivenessService } from "./liveness.ts";
import { PaymentService } from "./payments.ts";
import { PricingService, type QuoteAdapter } from "./pricing.ts";
import { Signer } from "./signing.ts";
import { StatsService } from "./stats.ts";
import { TakeoverService } from "./takeover.ts";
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
  const stats = new StatsService({ config, db, chain });
  return { config, db, chain, signer, events, auth, pricing, payments, takeover, desktops, leases, liveness, stats };
}
