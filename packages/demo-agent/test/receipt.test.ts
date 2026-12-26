import { keccak256, toBytes } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { verifyLiveness, type Liveness } from "../src/receipt.ts";

const api = privateKeyToAccount(generatePrivateKey());
const expected = { agentId: "7", desktopId: "desk-1", chainId: 84532, signer: api.address };

async function answer(changes: { timestamp?: number; alive?: boolean; signer?: typeof api; chainId?: number } = {}): Promise<Liveness> {
  const signer = changes.signer ?? api;
  const message = {
    erc8004AgentId: "7",
    desktopId: keccak256(toBytes("desk-1")),
    timestamp: String(changes.timestamp ?? Math.floor(Date.now() / 1000)),
    alive: changes.alive ?? true,
  };
  const signature = await signer.signTypedData({
    domain: { name: "CLACK Heartbeat", version: "1", chainId: changes.chainId ?? 84532 },
    types: {
      Heartbeat: [
        { name: "erc8004AgentId", type: "uint256" },
        { name: "desktopId", type: "bytes32" },
        { name: "timestamp", type: "uint64" },
        { name: "alive", type: "bool" },
      ],
    },
    primaryType: "Heartbeat",
    message: { ...message, erc8004AgentId: 7n, timestamp: BigInt(message.timestamp) },
  });
  return { alive: true, latencyMs: 1, uptime24h: { checks: 1, ratio: 1 }, receipt: { signer: signer.address, signature, message } };
}

describe("verifyLiveness", () => {
  it("accepts a fresh heartbeat for our desktop", async () => {
    await expect(verifyLiveness(await answer(), expected)).resolves.toBeUndefined();
  });
  it("refuses other signers, networks and altered messages", async () => {
    const stranger = privateKeyToAccount(generatePrivateKey());
    await expect(verifyLiveness(await answer({ signer: stranger }), expected)).rejects.toThrow(/signature/);
    await expect(verifyLiveness(await answer({ chainId: 8453 }), expected)).rejects.toThrow(/signature/);
    const altered = await answer({ alive: false });
    altered.receipt.message.alive = true;
    await expect(verifyLiveness(altered, expected)).rejects.toThrow(/signature/);
  });
  it("refuses heartbeats that are old, for something else, or say it is down", async () => {
    await expect(verifyLiveness(await answer({ timestamp: 1 }), expected)).rejects.toThrow(/not recent/);
    await expect(verifyLiveness(await answer(), { ...expected, agentId: "8" })).rejects.toThrow(/another agent/);
    await expect(verifyLiveness(await answer(), { ...expected, desktopId: "desk-2" })).rejects.toThrow(/another desktop/);
    await expect(verifyLiveness(await answer({ alive: false }), expected)).rejects.toThrow(/down/);
  });
});
