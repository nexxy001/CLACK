import { DockerRuntimeDriver, loadRuntimeConfig } from "@clack/desktop-runtime";
import { loadApiConfig } from "./config.ts";
import { connectDatabase } from "./db/client.ts";
import { loadRepositoryEnv } from "./env.ts";
import { buildApp } from "./http/app.ts";
import { createServices } from "./services.ts";
import { startWorker } from "./worker.ts";

loadRepositoryEnv();
const config = loadApiConfig();
const driver = new DockerRuntimeDriver({ config: loadRuntimeConfig() });
const database = await connectDatabase(config.databaseUrl);
const services = createServices({ config, db: database.db, driver });
// Before serving, so no request sees a desktop left half-made by a crash.
await services.desktops.reconcile(true);
const app = await buildApp(services, { logger: true });
await app.listen({ host: config.host, port: config.port });
const stopWorker = startWorker(services);
if (!config.enforcePayment) app.log.warn("X402_ENFORCE=false: desktops are free. For local testing only");

if (config.enforcePayment && config.burnRouter && !config.treasuryKey) {
  app.log.warn("TREASURY_PRIVATE_KEY is not set: the protocol margin is recorded but not forwarded");
}
if (Boolean(config.billingRegistry) !== Boolean(config.registryKey)) {
  app.log.warn("BILLING_REGISTRY_ADDRESS and REGISTRY_OPERATOR_PRIVATE_KEY are only used together: nothing is recorded onchain");
}

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  // Desktops keep running; only the control plane goes away.
  await app.close();
  await stopWorker();
  await database.close();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void stop());
