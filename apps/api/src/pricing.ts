import type { Address } from "viem";
import type { Chain } from "./chain.ts";
import type { ApiConfig, DiscountTier } from "./config.ts";

export type TokenSymbol = "USDC" | "NVDAc" | "ANTc";

export interface PaymentToken {
  symbol: TokenSymbol;
  address: Address;
  decimals: number;
}

/** Converts a dollar price into a token amount. Swap in any DEX or oracle. */
export interface QuoteAdapter {
  /** Atomic units of `token` worth `usdMicros`, rounded up. */
  quote(token: PaymentToken, usdMicros: number): Promise<bigint>;
}

/** Prices tokens by what it would cost to buy the rent in USDC on Uniswap v3. */
export class UniswapV3QuoteAdapter implements QuoteAdapter {
  readonly #chain: Chain;
  readonly #config: Pick<ApiConfig, "quoter" | "usdc" | "swapTokens">;

  constructor(chain: Chain, config: Pick<ApiConfig, "quoter" | "usdc" | "swapTokens">) {
    this.#chain = chain;
    this.#config = config;
  }

  async quote(token: PaymentToken, usdMicros: number): Promise<bigint> {
    if (token.symbol === "USDC") return BigInt(usdMicros); // USDC has 6 decimals.
    const pool = this.#config.swapTokens.find((t) => t.symbol === token.symbol);
    if (!pool) throw new Error(`No pool configured for ${token.symbol}`);
    const amount = await this.#chain.quoteExactOutput({
      quoter: this.#config.quoter,
      tokenIn: token.address,
      tokenOut: this.#config.usdc,
      fee: pool.poolFee,
      amountOut: BigInt(usdMicros),
    });
    if (amount <= 0n) throw new Error(`Empty quote for ${token.symbol}`);
    return amount;
  }
}

export interface WalletTerms {
  /** Whole-token threshold of the tier reached, or 0. */
  tier: number;
  discountBps: number;
  maxDesktops: number;
  hourlyUsdMicros: number;
}

const BALANCE_TTL_MS = 60_000;
const MAX_CACHED = 10_000;

/** Applies $CLACK holder tiers from a live balance. Nothing is staked or locked. */
export class PricingService {
  readonly #config: ApiConfig;
  readonly #chain: Chain;
  readonly #quotes: QuoteAdapter;
  readonly #balances = new Map<string, { value: Promise<bigint>; expires: number }>();
  readonly #now: () => number;

  constructor(options: {
    config: ApiConfig;
    chain: Chain;
    quotes?: QuoteAdapter;
    now?: () => number;
  }) {
    this.#config = options.config;
    this.#chain = options.chain;
    this.#quotes = options.quotes ?? new UniswapV3QuoteAdapter(options.chain, options.config);
    this.#now = options.now ?? Date.now;
  }

  terms(tier?: DiscountTier): WalletTerms {
    const discountBps = tier?.discountBps ?? 0;
    return {
      tier: tier?.minTokens ?? 0,
      discountBps,
      maxDesktops: Math.max(tier?.maxDesktops ?? 0, this.#config.baseMaxDesktops),
      hourlyUsdMicros: Math.ceil((this.#config.hourlyUsdMicros * (10_000 - discountBps)) / 10_000),
    };
  }

  /** Terms for a wallet. Falls back to list price if Base cannot be read. */
  async termsFor(wallet?: Address): Promise<WalletTerms> {
    const token = this.#config.protocolToken;
    if (!wallet || !token) return this.terms();
    try {
      const [balance, decimals] = await Promise.all([
        this.#balance(token, wallet),
        this.#chain.tokenDecimals(token),
      ]);
      const unit = 10n ** BigInt(decimals);
      return this.terms(this.#config.tiers.findLast((t) => balance >= BigInt(t.minTokens) * unit));
    } catch {
      return this.terms();
    }
  }

  #balance(token: Address, wallet: Address): Promise<bigint> {
    const key = wallet.toLowerCase();
    const cached = this.#balances.get(key);
    if (cached && cached.expires > this.#now()) return cached.value;
    const value = this.#chain.tokenBalance(token, wallet);
    if (this.#balances.size >= MAX_CACHED) this.#balances.clear();
    this.#balances.set(key, { value, expires: this.#now() + BALANCE_TTL_MS });
    value.catch(() => this.#balances.delete(key)); // Failures are not cached.
    return value;
  }

  async tokens(): Promise<PaymentToken[]> {
    const tokens: PaymentToken[] = [{ symbol: "USDC", address: this.#config.usdc, decimals: 6 }];
    for (const { symbol, address } of this.#config.swapTokens) {
      if (!address) continue;
      try {
        tokens.push({ symbol, address, decimals: await this.#chain.tokenDecimals(address) });
      } catch {
        // Unreadable right now, so it is not offered.
      }
    }
    return tokens;
  }

  /** Live amounts for every token that can be priced, or only `symbol`. */
  async quoteAll(usdMicros: number, symbol?: TokenSymbol) {
    const tokens = (await this.tokens()).filter((t) => !symbol || t.symbol === symbol);
    const quotes = await Promise.all(
      tokens.map(async (token) => {
        try {
          return { token, amount: await this.#quotes.quote(token, usdMicros) };
        } catch {
          return undefined; // No pool or no RPC: do not offer this token.
        }
      }),
    );
    return quotes.filter((quote) => quote !== undefined);
  }
}

export const usd = (micros: number) => (micros / 1_000_000).toFixed(6).replace(/(\.\d\d\d*?)0+$/, "$1");
