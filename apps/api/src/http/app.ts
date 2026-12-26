import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentPayload } from "@x402/core/types";
import Fastify, { type FastifyRequest } from "fastify";
import type { z } from "zod";
import { ApiError, PaymentRequiredError, toApiError } from "../errors.ts";
import { createMcpServer } from "../mcp.ts";
import { createOperations } from "../operations.ts";
import type { Services } from "../services.ts";
import { attachVncProxy } from "../vnc/proxy.ts";
import { buildLlmsTxt } from "./llms.ts";
import { buildOpenApi } from "./openapi.ts";
import { createRoutes } from "./routes.ts";

export async function buildApp(services: Services, options: { logger?: boolean } = {}) {
  const { config, auth } = services;
  const app = Fastify({
    logger: options.logger
      ? {
          serializers: {
            // Without the query string, which can carry a live-view ticket.
            req: (request) => ({ method: request.method, url: request.url.split("?")[0] }),
          },
        }
      : false,
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    forceCloseConnections: true,
  });

  // Many clients send a JSON content type with no body; treat that as no body.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    if (body === "") return done(null, undefined);
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new ApiError(400, "bad_request", "The body is not valid JSON"));
    }
  });

  app.setErrorHandler((error, request, reply) => {
    const known = toApiError(error);
    if (known.status >= 500 && !(error instanceof ApiError)) request.log.error(error);
    void reply.status(known.status);
    if (known.status === 401) void reply.header("www-authenticate", 'Bearer realm="clack"');
    const body = { error: { code: known.code, message: known.message, ...known.details } };
    if (known instanceof PaymentRequiredError) {
      void reply.header("payment-required", encodePaymentRequiredHeader(known.paymentRequired));
      return reply.send({ ...body, paymentRequired: known.paymentRequired });
    }
    return reply.send(body);
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.status(404).send({ error: { code: "not_found", message: "No such endpoint" } }),
  );

  await app.register(cors, {
    origin: config.webUrl ? [config.webUrl] : false,
    methods: ["GET", "POST", "DELETE"],
    exposedHeaders: ["payment-required", "payment-response", "www-authenticate"],
  });
  await app.register(rateLimit, { max: config.rateLimitPerMinute, timeWindow: "1 minute" });

  const operations = createOperations(services);
  const routes = createRoutes(services, operations);
  const openapi = buildOpenApi(routes, config.publicUrl);
  const llms = buildLlmsTxt(config);

  for (const route of routes) {
    app.route({
      method: route.method,
      url: route.path.replace(/\{(\w+)\}/g, ":$1"),
      handler: async (request, reply) => {
        const identity =
          route.access === "public" ? undefined : auth.identify(request.headers.authorization);
        if (route.access === "wallet" && !identity) {
          throw new ApiError(401, "unauthorized", "Sign in with your wallet first");
        }
        const result = await route.handle({
          params: parse(route.params, request.params, "path") as Record<string, string>,
          query: parse(route.query, request.query, "query") as Record<string, never>,
          body: parse(route.body, request.body ?? {}, "body") as never,
          identity,
          origin: request.headers.origin,
          payment: route.access === "payable" ? readPayment(request) : undefined,
          settled: (settlement) => {
            if (settlement) void reply.header("payment-response", encodePaymentResponseHeader(settlement));
          },
        });
        void reply.status(route.status ?? 200);
        if (route.access !== "public") void reply.header("cache-control", "no-store");
        return result;
      },
    });
  }

  app.get("/openapi.json", async () => openapi);
  app.get("/llms.txt", (_request, reply) => reply.type("text/plain; charset=utf-8").send(llms));

  // Stateless: every request carries its own login, so there are no sessions
  // to keep, hijack or expire.
  app.post("/mcp", async (request, reply) => {
    const server = createMcpServer(services, operations, auth.identify(request.headers.authorization));
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport as Parameters<typeof server.connect>[0]);
    // The SDK answers on the raw response, which skips Fastify's own headers.
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.hijack();
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });
  app.route({
    method: ["GET", "DELETE"],
    url: "/mcp",
    handler: async (_request, reply) => {
      void reply.header("allow", "POST");
      throw new ApiError(405, "method_not_allowed", "This MCP server is stateless. Use POST");
    },
  });

  const vnc = attachVncProxy(app.server, services);
  app.addHook("preClose", async () => vnc.close());
  return app;
}

function parse(schema: z.ZodType | undefined, value: unknown, where: string): unknown {
  if (!schema) return {};
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map(({ path, message }) => ({ path: path.join("."), message }));
  const first = issues[0];
  throw new ApiError(
    400,
    "invalid_request",
    `Invalid ${where}${first?.path ? ` (${first.path})` : ""}: ${first?.message}`,
    { issues },
  );
}

function readPayment(request: FastifyRequest): PaymentPayload | undefined {
  const header = request.headers["payment-signature"];
  if (header === undefined) return undefined;
  try {
    return decodePaymentSignatureHeader(String(header));
  } catch {
    throw new ApiError(400, "invalid_payment", "PAYMENT-SIGNATURE is not a valid x402 v2 payment");
  }
}
