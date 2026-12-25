import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * In a checkout, reads the root .env and runs from the repository root, so that
 * relative paths mean the same however the process was started.
 */
export function loadRepositoryEnv(): void {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  if (!existsSync(new URL("../../../pnpm-workspace.yaml", import.meta.url))) return;
  process.chdir(root);
  if (existsSync(".env")) process.loadEnvFile(".env");
}
