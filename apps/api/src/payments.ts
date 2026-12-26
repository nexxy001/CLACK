import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
} from "@x402/core/types";
import { and, eq, isNull } from "drizzle-orm";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import type { Chain } from "./chain.ts";
import { lower } from "./chain.ts";
import type { ApiConfig } from "./config.ts";
import type { Database } from "./db/client.ts";
import { payments } from "./db/schema.ts";
import { ApiError, PaymentRequiredError } from "./errors.ts";
import type { Facilitator } from "./facilitator.ts";
import { marginOf } from "./margins.ts";
import { usd, type PaymentToken, type PricingService, type TokenSymbol } from "./pricing.ts";
import type { Signer } from "./signing.ts";

export const LEASE_HOURS = 1;
/** How long a quoted price stays valid, and how long an authorization lasts. */
const QUOTE_TTL_MS = 5 * 60_000;
/** Must outlive provisioning, because settlement comes after it. */
const AUTHORIZATION_SECONDS = 600;
const CONFIRM_TIMEOUT_MS = 20_000;

export interface Purchase {
  kind: "create" | "renew";
  /** Set for renewals. */
  desktopId?: string;
  /** Wallet whose holder discount applies. It must then be the one that pays. */
  payer?: Address;
  token?: TokenSymbol;
}

const quoteSchema = z.object({
  kind: z.enum(["create", "renew"]),
  desktopId: z.string().nullable(),
  payer: z.string().nullable(),
  symbol: z.enum(["USDC", "NVDAc", "ANTc"]),
  decimals: z.number(),
  usdMicros: z.number(),
  discountBps: z.number(),
  asset: z.string(),
  amount: z.string(),
  payTo: z.string(),
  expires: z.number(),
});
type Quote = z.infer<typeof quoteSchema>;

const paymentSchema = z.looseObject({
  x402Version: z.literal(2),
  accepted: z.looseObject({
    extra: z.looseObject({ clackQuote: z.string().max(4000) }),
  }),
  payload: z.record(z.string(), z.unknown()),
});
const authorizationSchema = z.union([
  z.looseObject({ authorization: z.looseObject({ from: z.string(), nonce: z.string() }) }),
  z.looseObject({ permit2Authorization: z.looseObject({ from: z.string(), nonce: z.string() }) }),
]);

/** Who claims to be paying, and the single-use id of what they signed. */
function readAuthorization(payment: PaymentPayload): { from: Address; nonce: string } {
  const parsed = authorizationSchema.safeParse(payment.payload);
  const signed = parsed.success
    ? "authorization" in parsed.data
      ? (parsed.data.authorization as { from: string; nonce: string })
      : (parsed.data.permit2Authorization as { from: string; nonce: string })
    : undefined;
  if (!signed || !isAddress(signed.from, { strict: false })) {
    throw new ApiError(400, "invalid_payment", "Unsupported x402 payment payload");
  }
  return { from: lower(signed.from), nonce: signed.nonce.toLowerCase() };
}

/** The payer named in a payment. Not proven until the payment is verified. */
export const claimedPayer = (payment: PaymentPayload): Address => readAuthorization(payment).from;

/** A payment whose signature and funds were checked but which is not yet taken. */
export interface VerifiedPayment {
  id: string;
  payer: Address;
  /** Takes the money. Throws, having recorded why, if that fails. */
  settle(desktopId: string): Promise<SettleResponse>;
  /** Abandons the payment. The payer is not charged. */
  cancel(reason: string): Promise<void>;
}

export class PaymentService {
  readonly #config: ApiConfig;
  readonly #db: Database;
  readonly #chain: Chain;
  readonly #pricing: PricingService;
  readonly #facilitator: Facilitator;
  readonly #signer: Signer;

  constructor(options: {
    config: ApiConfig;
    db: Database;
    chain: Chain;
    pricing: PricingService;
    facilitator: Facilitator;
    signer: Signer;
  }) {
    this.#config = options.config;
    this.#db = options.db;
    this.#chain = options.chain;
    this.#pricing = options.pricing;
    this.#facilitator = options.facilitator;
    this.#signer = options.signer;
  }

  get enforced() {
    return this.#config.enforcePayment;
  }

  /** The 402 answer: one signed quote for each token we can price. */
  async paymentRequired(purchase: Purchase, error?: string): Promise<PaymentRequired> {
    const { payTo, chainId, publicUrl } = this.#config;
    if (!payTo) throw new ApiError(503, "payments_unavailable", "No payment address is configured");
    const terms = await this.#pricing.termsFor(purchase.payer);
    const quotes = await this.#pricing.quoteAll(terms.hourlyUsdMicros, purchase.token);
    if (quotes.length === 0) {
      throw new ApiError(503, "quote_unavailable", `${purchase.token ?? "No token"} cannot be priced now`);
    }
    const accepts = quotes.map(({ token, amount }) => {
      const quote: Quote = {
        kind: purchase.kind,
        desktopId: purchase.desktopId ?? null,
        // Only a discounted price is tied to one wallet.
        payer: terms.discountBps > 0 && purchase.payer ? lower(purchase.payer) : null,
        symbol: token.symbol,
        decimals: token.decimals,
        usdMicros: terms.hourlyUsdMicros,
        discountBps: terms.discountBps,
        asset: getAddress(token.address),
        amount: amount.toString(),
        payTo,
        expires: Date.now() + QUOTE_TTL_MS,
      };
      return this.#requirements(quote, this.#signer.seal("quote", quote));
    });
    const path =
      purchase.kind === "create" ? "/v1/desktops" : `/v1/desktops/${purchase.desktopId}/renew`;
    const discount = terms.discountBps ? `, ${terms.discountBps / 100}% $CLACK holder discount` : "";
    return {
      x402Version: 2,
      error: error ?? "Payment required",
      resource: {
        url: `${publicUrl}${path}`,
        description: `CLACK desktop, ${LEASE_HOURS} hour on eip155:${chainId} for $${usd(terms.hourlyUsdMicros)}${discount}`,
        mimeType: "application/json",
      },
      accepts,
    };
  }

  #requirements(quote: Quote, sealed: string): PaymentRequirements {
    return {
      scheme: "exact",
      network: `eip155:${this.#config.chainId}`,
      asset: quote.asset,
      amount: quote.amount,
      payTo: quote.payTo,
      maxTimeoutSeconds: AUTHORIZATION_SECONDS,
      extra: {
        ...(quote.symbol === "USDC"
          ? this.#config.usdcDomain
          : { assetTransferMethod: "permit2" }),
        symbol: quote.symbol,
        decimals: quote.decimals,
        clackQuote: sealed,
      },
    };
  }

  /**
   * Checks a payment against the quote it answers. Throws PaymentRequiredError
   * with a fresh quote when it is missing or not acceptable.
   */
  async verify(purchase: Purchase, payment?: PaymentPayload): Promise<VerifiedPayment> {
    const reject = async (reason: string): Promise<never> => {
      throw new PaymentRequiredError(await this.paymentRequired(purchase, reason));
    };
    if (!payment) return reject("Payment required");
    const parsed = paymentSchema.safeParse(payment);
    if (!parsed.success) return reject("The payment does not answer a CLACK quote");

    // The quote is ours and carries every price term, so nothing the client
    // echoes back in `accepted` has to be trusted.
    const sealed = parsed.data.accepted.extra.clackQuote;
    const opened = quoteSchema.safeParse(this.#signer.open("quote", sealed));
    if (!opened.success) return reject("The quote was not issued by this server");
    const quote = opened.data;
    const { from, nonce } = readAuthorization(payment);
    if (quote.expires < Date.now()) return reject("The quote has expired");
    if (quote.kind !== purchase.kind || quote.desktopId !== (purchase.desktopId ?? null)) {
      return reject("The quote is for something else");
    }
    if (quote.payTo !== this.#config.payTo) return reject("The payment address has changed");
    if (quote.payer && quote.payer !== from) {
      return reject("This discounted quote belongs to a different wallet");
    }

    const requirements = this.#requirements(quote, sealed);
    const signed: PaymentPayload = { ...payment, accepted: requirements };
    let verdict;
    try {
      verdict = await this.#facilitator.verify(signed, requirements);
    } catch (error) {
      const reason = (error as { invalidReason?: string }).invalidReason;
      if (reason) return reject(reason);
      throw new ApiError(502, "facilitator_unavailable", "The payment could not be checked. You were not charged");
    }
    if (!verdict.isValid) return reject(verdict.invalidReason ?? "The payment is not valid");
    if (verdict.payer && lower(verdict.payer) !== from) return reject("Payer mismatch");

    // Claiming the authorization stops one signature from starting many desktops.
    const [row] = await this.#db
      .insert(payments)
      .values({
        kind: quote.kind,
        desktopId: quote.desktopId,
        payer: from,
        chainId: this.#config.chainId,
        tokenSymbol: quote.symbol,
        tokenAddress: lower(quote.asset),
        tokenDecimals: quote.decimals,
        amount: quote.amount,
        usdMicros: quote.usdMicros,
        discountBps: quote.discountBps,
        hours: LEASE_HOURS,
        payTo: lower(quote.payTo),
        marginAmount: marginOf(BigInt(quote.amount), this.#config.marginBps).toString(),
        authorizationId: `${this.#config.chainId}:${lower(quote.asset)}:${from}:${nonce}`,
        status: "verified",
      })
      .onConflictDoNothing({ target: payments.authorizationId })
      .returning({ id: payments.id });
    if (!row) throw new ApiError(409, "payment_already_used", "This payment was already submitted");

    return {
      id: row.id,
      payer: from,
      settle: (desktopId) => this.#settle(row.id, desktopId, signed, requirements, from),
      cancel: async (reason) => {
        await this.#update(row.id, { status: "canceled", error: reason });
      },
    };
  }

  async #settle(
    id: string,
    desktopId: string,
    payment: PaymentPayload,
    requirements: PaymentRequirements,
    payer: Address,
  ): Promise<SettleResponse> {
    await this.#update(id, { status: "settling", desktopId });
    let result: SettleResponse;
    try {
      // The authorization is single-use onchain, so a retry cannot charge twice.
      result = await this.#facilitator
        .settle(payment, requirements)
        .catch(() => this.#facilitator.settle(payment, requirements));
    } catch (error) {
      await this.#update(id, { status: "unknown", error: (error as Error).message.slice(0, 500) });
      throw new ApiError(
        502,
        "settlement_unknown",
        "The payment network did not answer. If you were charged, quote this payment id to support",
        { paymentId: id },
      );
    }
    if (!result.success) {
      const reason = result.errorReason ?? "settlement_failed";
      await this.#update(id, { status: "failed", error: reason });
      throw new ApiError(402, "settlement_failed", `The payment failed: ${reason}`);
    }

    // Do not take the facilitator's word for it: look for the transfer on Base.
    const check = await this.#chain
      .checkTransfer(transferOf(result.transaction, requirements, payer), CONFIRM_TIMEOUT_MS)
      .catch(() => ({ status: "pending" }) as const);
    if (check.status === "mismatch") {
      await this.#update(id, { status: "failed", txHash: result.transaction, error: "transfer not found" });
      throw new ApiError(402, "settlement_failed", "The transaction does not contain the payment");
    }
    await this.#update(id, {
      status: "settled",
      txHash: result.transaction,
      settledAt: new Date(),
      blockNumber: check.status === "confirmed" ? check.blockNumber : null,
    });
    return result;
  }

  async #update(id: string, values: Partial<typeof payments.$inferInsert>) {
    await this.#db.update(payments).set(values).where(eq(payments.id, id));
  }

  /** Re-checks settled payments that Base had not shown us yet. */
  async confirmPending(): Promise<void> {
    const rows = await this.#db
      .select()
      .from(payments)
      .where(and(eq(payments.status, "settled"), isNull(payments.blockNumber)))
      .limit(20);
    for (const row of rows) {
      const check = await this.#chain.checkTransfer(
        {
          txHash: row.txHash as Hex,
          token: row.tokenAddress as Address,
          from: row.payer as Address,
          to: row.payTo as Address,
          amount: BigInt(row.amount),
        },
        2000,
      );
      if (check.status === "confirmed") await this.#update(row.id, { blockNumber: check.blockNumber });
      if (check.status === "mismatch") {
        await this.#update(row.id, { status: "failed", error: "transfer not found" });
      }
    }
  }
}

const transferOf = (txHash: string, r: PaymentRequirements, from: Address) => ({
  txHash: txHash as Hex,
  token: r.asset as Address,
  from,
  to: r.payTo as Address,
  amount: BigInt(r.amount),
});

export type { PaymentToken };
