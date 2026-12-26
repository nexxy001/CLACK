/**
 * Registers the demo agent's wallet in the ERC-8004 identity registry. Needs a
 * little ETH on the configured network.
 */
import { createWalletClient, http, parseAbi, parseEventLogs, publicActions, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { agentKey, agentRegistry, chain, rpcUrl } from "./env.ts";

const abi = parseAbi([
  "function register() returns (uint256 agentId)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);

const key = agentKey();
if (!key) throw new Error("Set DEMO_AGENT_PRIVATE_KEY in .env first");
if (chain.id === base.id && !process.argv.includes("--mainnet")) {
  throw new Error("This would spend real ETH on Base Mainnet. Add --mainnet if you mean it");
}
const account = privateKeyToAccount(key);
const client = createWalletClient({ account, chain, transport: http(rpcUrl) }).extend(publicActions);
await client.simulateContract({ address: agentRegistry, abi, functionName: "register" });
const hash = await client.writeContract({ address: agentRegistry, abi, functionName: "register" });
const receipt = await client.waitForTransactionReceipt({ hash });
const [minted] = parseEventLogs({ abi, logs: receipt.logs, eventName: "Transfer", args: { from: zeroAddress, to: account.address } });
if (receipt.status !== "success" || !minted) throw new Error(`Registration failed: ${hash}`);
console.log(`Registered ${account.address} on ${chain.name}: ${hash}`);
console.log(`Put this in .env:\nDEMO_ERC8004_AGENT_ID=${minted.args.tokenId}`);
