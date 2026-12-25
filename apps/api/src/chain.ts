import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  erc20Abi,
  getAddress,
  http,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  WaitForTransactionReceiptTimeoutError,
  type Address,
  type Hex,
} from "viem";
import { base, baseSepolia } from "viem/chains";
import type { ApiConfig } from "./config.ts";

export interface TransferQuery {
  txHash: Hex;
  token: Address;
  from: Address;
  to: Address;
  amount: bigint;
}
export type TransferCheck =
  | { status: "confirmed"; blockNumber: number }
  | { status: "mismatch" }
  /** Not visible on our RPC yet. */
  | { status: "pending" };

export interface BurnLog {
  txHash: string;
  logIndex: number;
  blockNumber: number;
  amount: bigint;
}

/** Everything CLACK reads from Base. */
export interface Chain {
  tokenBalance(token: Address, owner: Address): Promise<bigint>;
  tokenDecimals(token: Address): Promise<number>;
  /** Undefined when the agent is not registered. */
  agentOwner(registry: Address, agentId: bigint): Promise<Address | undefined>;
  /** Tokens needed to buy exactly `amountOut` of `tokenOut` from a v3 pool. */
  quoteExactOutput(query: {
    quoter: Address;
    tokenIn: Address;
    tokenOut: Address;
    fee: number;
    amountOut: bigint;
  }): Promise<bigint>;
  checkTransfer(query: TransferQuery, timeoutMs: number): Promise<TransferCheck>;
  verifyMessage(address: Address, message: string, signature: Hex): Promise<boolean>;
  blockNumber(): Promise<number>;
  burnLogs(token: Address, from: Address, fromBlock: number, toBlock: number): Promise<BurnLog[]>;
}

const registryAbi = parseAbi(["function ownerOf(uint256 agentId) view returns (address)"]);
const quoterAbi = parseAbi([
  "struct Params { address tokenIn; address tokenOut; uint256 amount; uint24 fee; uint160 sqrtPriceLimitX96; }",
  "function quoteExactOutputSingle(Params params) returns (uint256 amountIn, uint160 sqrtPriceX96After, uint32 ticksCrossed, uint256 gasEstimate)",
]);
const transferEvent = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
])[0];

export const BURN_ADDRESSES: Address[] = [
  "0x000000000000000000000000000000000000dEaD",
  "0x0000000000000000000000000000000000000000",
];

export function createBaseClient(config: Pick<ApiConfig, "chainId" | "rpcUrl">) {
  return createPublicClient({
    chain: config.chainId === base.id ? base : baseSepolia,
    transport: http(config.rpcUrl, { timeout: 10_000, retryCount: 2 }),
  });
}

export class BaseChain implements Chain {
  readonly #client: ReturnType<typeof createBaseClient>;
  readonly #decimals = new Map<Address, number>();

  constructor(config: Pick<ApiConfig, "chainId" | "rpcUrl">) {
    this.#client = createBaseClient(config);
  }

  tokenBalance(token: Address, owner: Address) {
    return this.#client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [owner],
    });
  }

  async tokenDecimals(token: Address) {
    const known = this.#decimals.get(token);
    if (known !== undefined) return known;
    const decimals = await this.#client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "decimals",
    });
    this.#decimals.set(token, decimals);
    return decimals;
  }

  async agentOwner(registry: Address, agentId: bigint) {
    try {
      return await this.#client.readContract({
        address: registry,
        abi: registryAbi,
        functionName: "ownerOf",
        args: [agentId],
      });
    } catch (error) {
      const reverted =
        error instanceof BaseError &&
        error.walk((cause) => cause instanceof ContractFunctionRevertedError) !== null;
      if (reverted) return undefined;
      throw error;
    }
  }

  async quoteExactOutput(query: Parameters<Chain["quoteExactOutput"]>[0]) {
    const { tokenIn, tokenOut, fee, amountOut } = query;
    const { result } = await this.#client.simulateContract({
      address: query.quoter,
      abi: quoterAbi,
      functionName: "quoteExactOutputSingle",
      args: [{ tokenIn, tokenOut, fee, amount: amountOut, sqrtPriceLimitX96: 0n }],
    });
    return result[0];
  }

  async checkTransfer(query: TransferQuery, timeoutMs: number): Promise<TransferCheck> {
    let receipt;
    try {
      receipt = await this.#client.waitForTransactionReceipt({
        hash: query.txHash,
        timeout: timeoutMs,
      });
    } catch (error) {
      if (error instanceof WaitForTransactionReceiptTimeoutError) return { status: "pending" };
      throw error;
    }
    if (receipt.status !== "success") return { status: "mismatch" };
    const transfers = parseEventLogs({ abi: [transferEvent], logs: receipt.logs });
    const paid = transfers.some(
      ({ address, args }) =>
        isAddressEqual(address, query.token) &&
        isAddressEqual(args.from, query.from) &&
        isAddressEqual(args.to, query.to) &&
        args.value === query.amount,
    );
    return paid
      ? { status: "confirmed", blockNumber: Number(receipt.blockNumber) }
      : { status: "mismatch" };
  }

  verifyMessage(address: Address, message: string, signature: Hex) {
    // Covers plain wallets as well as ERC-1271 and ERC-6492 smart accounts.
    return this.#client.verifyMessage({ address, message, signature });
  }

  async blockNumber() {
    return Number(await this.#client.getBlockNumber());
  }

  async burnLogs(token: Address, from: Address, fromBlock: number, toBlock: number) {
    const logs = await this.#client.getLogs({
      address: token,
      event: transferEvent,
      args: { from, to: BURN_ADDRESSES },
      fromBlock: BigInt(fromBlock),
      toBlock: BigInt(toBlock),
      strict: true,
    });
    return logs.map((log) => ({
      txHash: log.transactionHash,
      logIndex: log.logIndex,
      blockNumber: Number(log.blockNumber),
      amount: log.args.value,
    }));
  }
}

export const lower = (address: string) => getAddress(address).toLowerCase() as Address;
