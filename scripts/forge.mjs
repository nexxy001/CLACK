// Runs forge in packages/contracts, through WSL on Windows if it is not
// installed natively. Passes on the non-empty values of the root .env.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const cwd = fileURLToPath(new URL("packages/contracts", root));
const before = new Set(Object.keys(process.env));
const file = fileURLToPath(new URL(".env", root));
if (existsSync(file)) process.loadEnvFile(file);
const NEEDED =
  /^(BASE_RPC_URL|BASE_SEPOLIA_RPC_URL|USDC_|NVDAC_ADDRESS|ANTC_ADDRESS|PROTOCOL_TOKEN_ADDRESS|ERC8004_REGISTRY_ADDRESS|DEPLOY_|CONTRACT_|REGISTRY_OPERATOR_ADDRESS|HEARTBEAT_SIGNER_ADDRESS|BUYBACK_KEEPER_ADDRESS|FOUNDRY_|FORK_)/;
const env = { ...process.env };
for (const name of Object.keys(env)) {
  // An empty setting means "not set", and forge should not see unrelated secrets.
  if (env[name] === "" || (!before.has(name) && !NEEDED.test(name))) delete env[name];
}

const args = process.argv.slice(2);
const native = spawnSync("forge", ["--version"], { stdio: "ignore" }).status === 0;
let result;
if (native || process.platform !== "win32") {
  result = spawnSync("forge", args, { cwd, env, stdio: "inherit" });
} else {
  const names = Object.keys(env).filter((name) => NEEDED.test(name));
  env.WSLENV = [env.WSLENV, ...names.map((name) => `${name}/u`)].filter(Boolean).join(":");
  const command = 'PATH="$HOME/.foundry/bin:$PATH" exec forge "$@"';
  result = spawnSync("wsl.exe", ["-e", "bash", "-c", command, "forge", ...args], { cwd, env, stdio: "inherit" });
}
if (result.error) console.error("Could not run forge:", result.error.message);
process.exit(result.status ?? 1);
