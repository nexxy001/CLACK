import { createHmac } from "node:crypto";
import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { and, asc, eq, gt, isNotNull, lte } from "drizzle-orm";
import type { ApiConfig } from "./config.ts";
import type { Database } from "./db/client.ts";
import { desktops, events } from "./db/schema.ts";
import { ApiError } from "./errors.ts";
import type { Signer } from "./signing.ts";

const MAX_ATTEMPTS = 6;
const TIMEOUT_MS = 10_000;

/** Everything that is not the public internet. */
const internal = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) internal.addSubnet(net, bits, "ipv4");
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
// 6to4, Teredo and documentation ranges can embed or stand for internal hosts.
for (const [net, bits] of [["2002::", 16], ["2001::", 23], ["2001:db8::", 32]] as const) {
  internal.addSubnet(net, bits, "ipv6");
}

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !internal.check(ip, "ipv4");
  if (family === 6) return publicV6.check(ip, "ipv6") && !internal.check(ip, "ipv6");
  return false;
}

/** Resolves a host, refusing internal addresses at the moment of connecting. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    const allowed = addresses.filter(({ address }) => isPublicAddress(address));
    const first = allowed[0];
    if (!first) return callback(new Error("Host resolves to a private address"), "", 0);
    if (options.all) return callback(null, allowed);
    callback(null, first.address, first.family);
  });
};

/** Checks a webhook URL when a desktop is created. */
export function assertWebhookUrl(value: string, config: Pick<ApiConfig, "webhookAllowPrivate">) {
  if (config.webhookAllowPrivate) return;
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "https:" || (isIP(host) && !isPublicAddress(host)) || url.username) {
    throw new ApiError(400, "invalid_webhook", "webhookUrl must be a public https URL");
  }
}

function post(target: string, body: string, headers: Record<string, string>, allowPrivate: boolean) {
  return new Promise<number>((resolve, reject) => {
    const url = new URL(target);
    const request = (url.protocol === "https:" ? https : http).request(
      url,
      {
        method: "POST",
        headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // Redirects are not followed, so this check cannot be bypassed later.
        ...(allowPrivate ? {} : { lookup: publicLookup }),
      },
      (response) => {
        response.destroy(); // Only the status matters.
        resolve(response.statusCode ?? 0);
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

export type EventType =
  | "control.taken"
  | "control.returned"
  | "lease.expired"
  | "desktop.resumed"
  | "desktop.archived";

/** Records desktop events and delivers them to the owner's webhook. */
export class EventService {
  readonly #db: Database;
  readonly #config: Pick<ApiConfig, "webhookAllowPrivate">;
  readonly #signer: Signer;
  #delivering: Promise<void> | undefined;

  constructor(options: {
    db: Database;
    config: Pick<ApiConfig, "webhookAllowPrivate">;
    signer: Signer;
  }) {
    this.#db = options.db;
    this.#config = options.config;
    this.#signer = options.signer;
  }

  /** Lets the owner check that a webhook came from CLACK. */
  webhookSecret(desktopId: string): string {
    return this.#signer.mac("webhook-secret", desktopId);
  }

  async record(desktopId: string, type: EventType, data: Record<string, unknown> = {}) {
    const [desktop] = await this.#db
      .select({ url: desktops.webhookUrl })
      .from(desktops)
      .where(eq(desktops.id, desktopId));
    const deliverAt = desktop?.url ? new Date() : null;
    await this.#db.insert(events).values({ desktopId, type, data, deliverAt });
    if (deliverAt) void this.deliverDue().catch(() => {}); // The worker retries.
  }

  list(desktopId: string, after = 0) {
    return this.#db
      .select({ id: events.id, type: events.type, data: events.data, createdAt: events.createdAt })
      .from(events)
      .where(and(eq(events.desktopId, desktopId), gt(events.id, after)))
      .orderBy(asc(events.id))
      .limit(100);
  }

  /** Sends every webhook that is due. One run at a time. */
  async deliverDue(): Promise<void> {
    while (this.#delivering) await this.#delivering;
    this.#delivering = this.#deliver().finally(() => (this.#delivering = undefined));
    return this.#delivering;
  }

  async #deliver() {
    const due = await this.#db
      .select({ event: events, url: desktops.webhookUrl })
      .from(events)
      .innerJoin(desktops, eq(desktops.id, events.desktopId))
      .where(and(isNotNull(events.deliverAt), lte(events.deliverAt, new Date())))
      .orderBy(asc(events.id))
      .limit(50);
    await Promise.all(
      due.map(async ({ event, url }) => {
        const { id, desktopId, type, data, createdAt } = event;
        const body = JSON.stringify({ id, type, desktopId, createdAt, data });
        const timestamp = Math.floor(Date.now() / 1000);
        const signature = this.#sign(desktopId, `${timestamp}.${body}`);
        const headers = {
          "content-type": "application/json",
          "user-agent": "CLACK-Webhook/1",
          "x-clack-signature": `t=${timestamp},v1=${signature}`,
        };
        const status = url
          ? await post(url, body, headers, this.#config.webhookAllowPrivate).catch(() => 0)
          : 0;
        const delivered = status >= 200 && status < 300;
        const attempts = event.attempts + 1;
        const retryAt = new Date(Date.now() + 10_000 * 4 ** (attempts - 1)); // 10 s up to ~3 h
        await this.#db
          .update(events)
          .set({
            attempts,
            deliveredAt: delivered ? new Date() : null,
            deliverAt: delivered || attempts >= MAX_ATTEMPTS ? null : retryAt,
          })
          .where(eq(events.id, id));
      }),
    );
  }

  /** HMAC-SHA256, base64url, keyed with the text of `webhookSecret`. */
  #sign(desktopId: string, value: string) {
    return webhookSignature(this.webhookSecret(desktopId), value);
  }
}

export const webhookSignature = (secret: string, value: string) =>
  createHmac("sha256", secret).update(value).digest("base64url");
