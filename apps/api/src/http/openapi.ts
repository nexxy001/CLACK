import { z } from "zod";
import type { Route } from "./routes.ts";

const json = (schema: z.ZodType, io: "input" | "output") => {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: "any" });
  return rest as Record<string, unknown>;
};

const ERRORS: Record<number, string> = {
  400: "Invalid request",
  401: "Not signed in",
  402: "Payment required, or the lease has expired",
  403: "Not allowed",
  404: "Not found",
  409: "Conflict or limit reached",
  423: "human_takeover_active: a human is in control",
  429: "Too many requests",
  500: "Server error",
  502: "An upstream service failed",
  503: "Temporarily unavailable",
};

/** Builds the OpenAPI 3.1 document from the same definitions the server runs. */
export function buildOpenApi(routes: Route[], serverUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    const parameters = (["params", "query"] as const).flatMap((kind) => {
      const schema = route[kind];
      if (!schema) return [];
      const { properties = {}, required = [] } = json(schema, "input") as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      return Object.entries(properties).map(([name, value]) => ({
        name,
        in: kind === "params" ? "path" : "query",
        required: kind === "params" || required.includes(name),
        schema: value,
      }));
    });
    const errors = new Set([400, ...(route.errors ?? []), 429]);
    if (route.access !== "public") errors.add(401);
    if (route.access === "payable") errors.add(402).add(502);
    const paid = route.access === "payable";
    (paths[route.path] ??= {})[route.method.toLowerCase()] = {
      operationId: route.id,
      tags: [route.tag],
      summary: route.summary,
      ...(route.access === "public" ? { security: [] } : {}),
      ...(paid ? { security: [{ wallet: [] }, { x402: [] }] } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(route.body
        ? {
            requestBody: {
              required: Boolean((json(route.body, "input")["required"] as string[] | undefined)?.length),
              content: { "application/json": { schema: json(route.body, "input") } },
            },
          }
        : {}),
      responses: {
        [route.status ?? 200]: {
          description: "Success",
          content: { "application/json": { schema: json(route.response, "output") } },
          ...(paid ? { headers: { "PAYMENT-RESPONSE": { schema: { type: "string" }, description: "Base64 x402 settlement" } } } : {}),
        },
        ...Object.fromEntries(
          [...errors].sort().map((status) => [
            status,
            {
              description: ERRORS[status] ?? "Error",
              content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
              ...(status === 402 && paid
                ? { headers: { "PAYMENT-REQUIRED": { schema: { type: "string" }, description: "Base64 x402 quote" } } }
                : {}),
            },
          ]),
        ),
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "CLACK API",
      version: "0.1.0",
      description: "Persistent cloud desktops for AI agents on Base, paid by the hour over x402.",
    },
    servers: [{ url: serverUrl }],
    security: [{ wallet: [] }],
    paths,
    components: {
      securitySchemes: {
        wallet: { type: "http", scheme: "bearer", description: "Token from /v1/auth/token" },
        x402: { type: "apiKey", in: "header", name: "PAYMENT-SIGNATURE", description: "Base64 x402 v2 payment" },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: { code: { type: "string" }, message: { type: "string" } },
              additionalProperties: true,
            },
            paymentRequired: { type: "object", description: "The x402 quote, on 402 answers" },
          },
        },
      },
    },
  };
}
