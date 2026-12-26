import { isAddressEqual, keccak256, toBytes, verifyTypedData, type Address, type Hex } from "viem";

/** Answer of GET /v1/liveness/{erc8004AgentId}. */
export interface Liveness {
  alive: boolean;
  latencyMs: number | null;
  uptime24h: { checks: number; ratio: number };
  receipt: {
    signer: Address;
    signature: Hex;
    message: { erc8004AgentId: string; desktopId: Hex; timestamp: string; alive: boolean };
  };
}

const types = {
  Heartbeat: [
    { name: "erc8004AgentId", type: "uint256" },
    { name: "desktopId", type: "bytes32" },
    { name: "timestamp", type: "uint64" },
    { name: "alive", type: "bool" },
  ],
} as const;
const MAX_AGE_S = 120;

/**
 * Checks a signed heartbeat without trusting what the answer says about itself:
 * the domain, the types and the expected signer are all our own.
 */
export async function verifyLiveness(
  { receipt }: Liveness,
  expected: { agentId: string; desktopId: string; chainId: number; signer: Address },
): Promise<void> {
  const { message, signature } = receipt;
  const valid = await verifyTypedData({
    address: expected.signer,
    domain: { name: "CLACK Heartbeat", version: "1", chainId: expected.chainId },
    types,
    primaryType: "Heartbeat",
    message: {
      erc8004AgentId: BigInt(message.erc8004AgentId),
      desktopId: message.desktopId,
      timestamp: BigInt(message.timestamp),
      alive: message.alive,
    },
    signature,
  });
  if (!valid || !isAddressEqual(receipt.signer, expected.signer)) throw new Error("The heartbeat signature is not valid");
  if (message.erc8004AgentId !== expected.agentId) throw new Error("The heartbeat is for another agent");
  if (message.desktopId !== keccak256(toBytes(expected.desktopId))) throw new Error("The heartbeat is for another desktop");
  if (Math.abs(Date.now() / 1000 - Number(message.timestamp)) > MAX_AGE_S) throw new Error("The heartbeat is not recent");
  if (!message.alive) throw new Error("The heartbeat says the desktop is down");
}
