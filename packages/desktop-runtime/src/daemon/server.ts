import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ActionName, ErrorBody, HealthResult } from "../protocol.ts";
import type { ActionHandlers } from "./actions.ts";
import { BadRequestError, validators, type Screen } from "./validate.ts";

const MAX_BODY_BYTES = 1024 * 1024;
const MIN_TOKEN_LENGTH = 32;

export interface ServerOptions {
  token: string;
  screen: Screen;
  actions: ActionHandlers;
  health: () => Promise<HealthResult>;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "body_too_large", "Request body too large");
    chunks.push(chunk);
  }
  if (size === 0) return {};
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequestError("Body is not valid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new BadRequestError("Body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

export function createControlServer(options: ServerOptions): Server {
  if (options.token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`Control token must be at least ${MIN_TOKEN_LENGTH} characters`);
  }
  const expected = sha256(`Bearer ${options.token}`);

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const path = (request.url ?? "/").split("?")[0] ?? "/";
    if (request.method === "GET" && path === "/healthz") {
      const health = await options.health();
      return send(response, health.ok ? 200 : 503, health);
    }
    if (!timingSafeEqual(sha256(request.headers.authorization ?? ""), expected)) {
      throw new HttpError(401, "unauthorized", "Missing or invalid bearer token");
    }
    const name = path.startsWith("/v1/") ? path.slice(4) : "";
    if (!Object.hasOwn(validators, name)) throw new HttpError(404, "not_found", "Unknown action");
    if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "Use POST");
    send(response, 200, await dispatch(name as ActionName, await readJson(request)));
  }

  function dispatch<A extends ActionName>(name: A, body: Record<string, unknown>) {
    return options.actions[name](validators[name](body, options.screen));
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      const known =
        error instanceof BadRequestError ? new HttpError(400, "bad_request", error.message) : error;
      const [status, code] =
        known instanceof HttpError ? [known.status, known.code] : [500, "action_failed"];
      const message = known instanceof Error ? known.message : String(known);
      if (response.headersSent) return void response.destroy();
      send(response, status, { error: { code, message } } satisfies ErrorBody);
    });
  });
}
