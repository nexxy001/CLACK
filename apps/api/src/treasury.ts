import {
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  http,
  keccak256,
  parseAbi,
  publicActions,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import type { ApiConfig } from "./config.ts";

export interface SignedForward {
  hash: Hex;
  nonce: number;
  /** The signed transaction. Sending it again can never pay twice. */
  raw: Hex;
}
/** `replaced`: its nonce went to another transaction, so it can never run. */
export type ForwardStatus = "confirmed" | "reverted" | "replaced" | "pending";

/** The treasury wallet, able to pay into FeeBurnRouter and nothing else. */
export interface TreasuryWallet {
  /** Approves the router if needed and signs `accrueAndSplit`, without sending it. */
  signForward(token: Address, amount: bigint): Promise<SignedForward>;
  send(raw: Hex): Promise<void>;
  status(forward: { hash: Hex; nonce: number }, waitMs?: number): Promise<ForwardStatus>;
}

const routerAbi = parseAbi([
  "function accrueAndSplit(address token, uint256 amount) returns (uint256 toBurn, uint256 toLp)",
]);
/** About three minutes, so that every RPC node agrees which nonces are used. */
const NONCE_DEPTH = 100n;

export class BaseTreasuryWallet implements TreasuryWallet {
  readonly #router: Address;
  readonly #client;

  constructor(options: { config: Pick<ApiConfig, "chainId" | "rpcUrl">; key: Hex; router: Address }) {
    this.#router = options.router;
    this.#client = createSenderClient(options.config, options.key);
  }

  async signForward(token: Address, amount: bigint): Promise<SignedForward> {
    const client = this.#client;
    const { account } = client;
    const allowance = await client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "allowance",
      args: [account.address, this.#router],
    });
    if (allowance < amount) {
      const hash = await client.writeContract({
        address: token,
        abi: erc20Abi,
        functionName: "approve",
        args: [this.#router, amount],
      });
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
      if (receipt.status !== "success") throw new Error(`Approving ${token} failed: ${hash}`);
    }
    // Preparing it also simulates it, so a forward that would fail is not sent.
    const to = this.#router;
    const data = encodeFunctionData({ abi: routerAbi, functionName: "accrueAndSplit", args: [token, amount] });
    const { nonce, gas, maxFeePerGas, maxPriorityFeePerGas } = await client.prepareTransactionRequest({
      type: "eip1559",
      to,
      data,
    });
    const raw = await account.signTransaction({
      type: "eip1559",
      chainId: client.chain.id,
      to,
      data,
      nonce,
      gas,
      // Leaves room for a busier network, as this transaction cannot be repriced.
      maxFeePerGas: maxFeePerGas * 5n,
      maxPriorityFeePerGas,
    });
    return { hash: keccak256(raw), nonce, raw };
  }

  async send(raw: Hex) {
    await this.#client.sendRawTransaction({ serializedTransaction: raw });
  }

  async status({ hash, nonce }: { hash: Hex; nonce: number }, waitMs = 0): Promise<ForwardStatus> {
    const client = this.#client;
    try {
      const receipt = await (waitMs > 0
        ? client.waitForTransactionReceipt({ hash, timeout: waitMs }).catch(() => client.getTransactionReceipt({ hash }))
        : client.getTransactionReceipt({ hash }));
      // A sped-up copy has another hash and is found through its nonce below.
      if (receipt.transactionHash === hash) return receipt.status === "success" ? "confirmed" : "reverted";
    } catch (error) {
      if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
    }
    const blockNumber = (await client.getBlockNumber()) - NONCE_DEPTH;
    const used = await client.getTransactionCount({ address: client.account.address, blockNumber });
    return used > nonce ? "replaced" : "pending";
  }
}

/** A wallet that signs in this process and can also read Base. */
export function createSenderClient(config: Pick<ApiConfig, "chainId" | "rpcUrl">, key: Hex) {
  return createWalletClient({
    account: privateKeyToAccount(key),
    chain: config.chainId === base.id ? base : baseSepolia,
    transport: http(config.rpcUrl, { timeout: 15_000 }),
  }).extend(publicActions);
}
