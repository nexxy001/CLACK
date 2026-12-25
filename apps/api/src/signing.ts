import { createHmac, timingSafeEqual } from "node:crypto";

/** HMACs values under one secret, with a separate key for each purpose. */
export class Signer {
  readonly #secret: string;
  constructor(secret: string) {
    this.#secret = secret;
  }

  mac(purpose: string, value: string): string {
    const key = createHmac("sha256", this.#secret).update(`clack/${purpose}`).digest();
    return createHmac("sha256", key).update(value).digest("base64url");
  }

  /** Packs a JSON value into `payload.signature`. */
  seal(purpose: string, value: unknown): string {
    const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${payload}.${this.mac(purpose, payload)}`;
  }

  /** Returns the sealed value, or undefined if it was not signed by us. */
  open(purpose: string, sealed: string): unknown {
    const [payload = "", signature = "", extra] = sealed.split(".");
    const expected = Buffer.from(this.mac(purpose, payload));
    const actual = Buffer.from(signature);
    if (extra !== undefined || actual.length !== expected.length) return undefined;
    if (!timingSafeEqual(actual, expected)) return undefined;
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
  }
}
