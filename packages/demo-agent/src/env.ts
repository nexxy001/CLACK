import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Hex } from "viem";
import { base, baseSepolia } from "viem/chains";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
if (existsSync(`${root}.env`)) process.loadEnvFile(`${root}.env`);

/** An empty setting in .env means "not set". */
export const setting = (name: string) => process.env[name] || undefined;

const mainnet = setting("CLACK_NETWORK") === "base";
export const chain = mainnet ? base : baseSepolia;
export const rpcUrl = setting(mainnet ? "BASE_RPC_URL" : "BASE_SEPOLIA_RPC_URL");
export const agentRegistry = (setting("ERC8004_REGISTRY_ADDRESS") ??
  (mainnet
    ? "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432"
    : "0x8004A818BFB912233c491871b3d84c89A494BD9e")) as Hex;

export function agentKey(): Hex | undefined {
  const key = setting("DEMO_AGENT_PRIVATE_KEY");
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("DEMO_AGENT_PRIVATE_KEY must be a 0x-prefixed 32-byte key");
  return key as Hex | undefined;
}
