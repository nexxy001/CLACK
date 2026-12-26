import { and, eq, gt, lt } from "drizzle-orm";
import { getAddress, verifyMessage, type Address, type Hex } from "viem";
import { createSiweMessage, generateSiweNonce, parseSiweMessage, validateSiweMessage } from "viem/siwe";
import { z } from "zod";
import { lower, type Chain } from "./chain.ts";
import type { ApiConfig } from "./config.ts";
import type { Database } from "./db/client.ts";
import { authNonces } from "./db/schema.ts";
import { ApiError } from "./errors.ts";
import type { Signer } from "./signing.ts";

const CHALLENGE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_MS = 24 * 3_600_000;
const LIVE_VIEW_TTL_MS = 30 * 60_000;

const tokenSchema = z.object({
  /** Wallet, lower case. */
  sub: z.string(),
  /** Set when the token only opens the live view of this desktop. */
  desktopId: z.string().optional(),
  exp: z.number(),
});

export interface Identity {
  wallet: Address;
  /** Limits the caller to viewing and controlling this one desktop. */
  onlyDesktop?: string;
}

/** Wallet login (Sign-In with Ethereum) and the tokens it hands out. */
export class AuthService {
  readonly #config: ApiConfig;
  readonly #db: Database;
  readonly #chain: Chain;
  readonly #signer: Signer;

  constructor(options: { config: ApiConfig; db: Database; chain: Chain; signer: Signer }) {
    this.#config = options.config;
    this.#db = options.db;
    this.#chain = options.chain;
    this.#signer = options.signer;
  }

  /** Wallets warn if a login names another site, so the dashboard gets its own. */
  #site(origin: string | undefined): string {
    const { webUrl, publicUrl } = this.#config;
    return webUrl && origin === webUrl ? webUrl : publicUrl;
  }

  async challenge(wallet: string, origin?: string): Promise<{ message: string; expiresAt: string }> {
    const expirationTime = new Date(Date.now() + CHALLENGE_TTL_MS);
    const nonce = generateSiweNonce();
    await this.#db.insert(authNonces).values({ nonce, expiresAt: expirationTime });
    const message = createSiweMessage({
      address: getAddress(wallet),
      chainId: this.#config.chainId,
      domain: new URL(this.#site(origin)).host,
      uri: this.#site(origin),
      version: "1",
      statement: "Sign in to CLACK. This does not cost anything.",
      nonce,
      expirationTime,
    });
    return { message, expiresAt: expirationTime.toISOString() };
  }

  async login(message: string, signature: Hex) {
    const denied = new ApiError(401, "invalid_login", "The login is invalid or has expired");
    const fields = parseSiweMessage(message);
    const valid = [this.#config.publicUrl, this.#site(this.#config.webUrl)].some((url) =>
      validateSiweMessage({ message: fields, domain: new URL(url).host }),
    );
    if (!valid || !fields.address || !fields.nonce || fields.chainId !== this.#config.chainId) throw denied;
    // Plain wallets verify offline; only smart accounts need Base.
    const plain = await verifyMessage({ address: fields.address, message, signature }).catch(() => false);
    if (!plain && !(await this.#chain.verifyMessage(fields.address, message, signature).catch(() => false))) {
      throw denied;
    }
    const used = await this.#db
      .delete(authNonces)
      .where(and(eq(authNonces.nonce, fields.nonce), gt(authNonces.expiresAt, new Date())))
      .returning();
    if (used.length === 0) throw denied;
    return this.accessToken(fields.address);
  }

  accessToken(wallet: Address) {
    const exp = Date.now() + ACCESS_TTL_MS;
    const token = this.#signer.seal("access", { sub: lower(wallet), exp });
    return { accessToken: token, wallet: lower(wallet), expiresAt: new Date(exp).toISOString() };
  }

  /** For links given to a human: opens and controls one desktop, nothing else. */
  liveViewToken(wallet: Address, desktopId: string) {
    const exp = Date.now() + LIVE_VIEW_TTL_MS;
    const token = this.#signer.seal("access", { sub: lower(wallet), desktopId, exp });
    return { token, expiresAt: new Date(exp).toISOString() };
  }

  /** Undefined without a token; throws if there is one but it is not valid. */
  identify(authorization: string | undefined): Identity | undefined {
    if (!authorization) return undefined;
    const token = /^Bearer (\S+)$/i.exec(authorization)?.[1];
    const parsed = tokenSchema.safeParse(token ? this.#signer.open("access", token) : undefined);
    if (!parsed.success || parsed.data.exp < Date.now()) {
      throw new ApiError(401, "invalid_token", "The access token is invalid or has expired");
    }
    const { sub, desktopId } = parsed.data;
    return desktopId ? { wallet: sub as Address, onlyDesktop: desktopId } : { wallet: sub as Address };
  }

  async purgeExpired(): Promise<void> {
    await this.#db.delete(authNonces).where(lt(authNonces.expiresAt, new Date()));
  }
}
