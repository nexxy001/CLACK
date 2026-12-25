import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { RuntimeError } from "./errors.ts";

/**
 * The agent (or wallet) that owns a desktop. `secret` is mixed into every data
 * key, so the master key alone cannot decrypt an agent's data.
 */
export interface AgentScope {
  ownerId: string;
  secret: string;
}

/** Source of the 32-byte master key. Implement this to unwrap it with a KMS. */
export interface MasterKeyProvider {
  getMasterKey(): Promise<Buffer>;
}

/** A data key encrypted under a key derived from master key + agent secret. */
export interface WrappedKey {
  iv: string;
  ciphertext: string;
  tag: string;
}

const MIN_SECRET_LENGTH = 16;

export class KeyManager {
  readonly #provider: MasterKeyProvider;

  constructor(master: Buffer | MasterKeyProvider) {
    this.#provider = Buffer.isBuffer(master) ? { getMasterKey: async () => master } : master;
  }

  async #derive(purpose: string, salt: string, length: number, secret = ""): Promise<Buffer> {
    const master = await this.#provider.getMasterKey();
    if (master.length !== 32) throw new RuntimeError("invalid_config", "Master key must be 32 bytes");
    const input = Buffer.concat([master, Buffer.from(secret, "utf8")]);
    return Buffer.from(hkdfSync("sha256", input, salt, `clack/v1/${purpose}`, length));
  }

  /** Bearer token for a desktop's control daemon. Re-derivable, so never stored. */
  async controlToken(desktopId: string): Promise<string> {
    return (await this.#derive("control-token", desktopId, 32)).toString("base64url");
  }

  /** VNC authentication only uses the first 8 characters of a password. */
  async vncPassword(desktopId: string): Promise<string> {
    return (await this.#derive("vnc-password", desktopId, 6)).toString("base64url");
  }

  /** Public tag that lets the runtime check a caller's scope before acting on it. */
  async scopeFingerprint(desktopId: string, scope: AgentScope): Promise<string> {
    assertScope(scope);
    const salt = `${desktopId}\0${scope.ownerId}`;
    return (await this.#derive("scope-fingerprint", salt, 16, scope.secret)).toString("hex");
  }

  /** Creates a random data key and its wrapped form. `context` is authenticated. */
  async createDataKey(context: string, scope: AgentScope) {
    const dataKey = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", await this.#kek(context, scope), iv);
    cipher.setAAD(Buffer.from(context));
    const ciphertext = Buffer.concat([cipher.update(dataKey), cipher.final()]);
    const wrapped: WrappedKey = {
      iv: iv.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
    };
    return { dataKey, wrapped };
  }

  async unwrapDataKey(wrapped: WrappedKey, context: string, scope: AgentScope): Promise<Buffer> {
    const kek = await this.#kek(context, scope);
    try {
      const decipher = createDecipheriv("aes-256-gcm", kek, Buffer.from(wrapped.iv, "base64"), {
        authTagLength: 16,
      });
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(Buffer.from(wrapped.tag, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(wrapped.ciphertext, "base64")),
        decipher.final(),
      ]);
    } catch (cause) {
      throw new RuntimeError("forbidden", "Cannot unlock data key: wrong agent secret or master key", {
        cause,
      });
    }
  }

  async #kek(context: string, scope: AgentScope): Promise<Buffer> {
    assertScope(scope);
    return this.#derive("data-key-wrap", `${context}\0${scope.ownerId}`, 32, scope.secret);
  }
}

function assertScope(scope: AgentScope): void {
  if (!scope.ownerId) throw new RuntimeError("invalid_argument", "ownerId is required");
  if (scope.secret.length < MIN_SECRET_LENGTH) {
    throw new RuntimeError(
      "invalid_argument",
      `Agent secret must be at least ${MIN_SECRET_LENGTH} characters`,
    );
  }
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
