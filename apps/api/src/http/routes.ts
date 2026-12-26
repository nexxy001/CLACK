import type { PaymentPayload, SettleResponse } from "@x402/core/types";
import { sql } from "drizzle-orm";
import type { Hex } from "viem";
import { z } from "zod";
import { actionSchemas, GUI_ACTIONS, type ActionName } from "../actions.ts";
import type { Identity } from "../auth.ts";
import { lower } from "../chain.ts";
import type { Operations } from "../operations.ts";
import type { Services } from "../services.ts";
import { agentId, desktopId, desktopView, inputs, snapshotId, snapshotView, views } from "./schemas.ts";

export interface Call {
  params: Record<string, string>;
  query: Record<string, never>;
  body: never;
  identity: Identity | undefined;
  payment: PaymentPayload | undefined;
  /** Reports a settled payment in the PAYMENT-RESPONSE header. */
  settled: (settlement: SettleResponse | undefined) => void;
  /** Website the request came from, if a browser sent it. */
  origin: string | undefined;
}

export interface Route {
  method: "GET" | "POST" | "DELETE";
  /** In OpenAPI form: `/v1/desktops/{id}`. */
  path: string;
  id: string;
  tag: "Public" | "Auth" | "Desktops" | "Snapshots" | "Actions";
  summary: string;
  /** `public` needs no login, `wallet` does, `payable` takes a login or an x402 payment. */
  access: "public" | "wallet" | "payable";
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodObject;
  status?: number;
  response: z.ZodType;
  /** Extra documented error statuses. */
  errors?: number[];
  handle: (call: Call) => Promise<unknown>;
}

type Out<S> = S extends z.ZodType ? z.output<S> : Record<string, never>;

/** Gives `handle` the types of the route's schemas. */
function route<
  P extends z.ZodObject | undefined = undefined,
  Q extends z.ZodObject | undefined = undefined,
  B extends z.ZodObject | undefined = undefined,
>(
  definition: Omit<Route, "params" | "query" | "body" | "handle"> & {
    params?: P;
    query?: Q;
    body?: B;
    handle: (
      call: Omit<Call, "params" | "query" | "body"> & { params: Out<P>; query: Out<Q>; body: Out<B> },
    ) => Promise<unknown>;
  },
): Route {
  return definition as unknown as Route;
}

export function createRoutes(services: Services, operations: Operations): Route[] {
  const { config, db, auth, desktops, events, liveness, stats } = services;
  const id = z.object({ id: desktopId });
  const open = z.record(z.string(), z.unknown());

  const actionSummaries: Record<ActionName, string> = {
    screenshot: "Take a screenshot",
    click: "Click a point on the screen",
    type: "Type text into the focused field",
    key: "Press a key or key combination",
    scroll: "Scroll at a point on the screen",
    shell: "Run a shell command as the desktop user",
  };
  const actions = (Object.keys(actionSchemas) as ActionName[]).map((name) =>
    route({
      method: "POST",
      path: `/v1/desktops/{id}/actions/${name}`,
      id: `action_${name}`,
      tag: "Actions",
      summary: GUI_ACTIONS.has(name)
        ? `${actionSummaries[name]}. Answers 423 human_takeover_active while a human is in control`
        : actionSummaries[name],
      access: "wallet",
      params: id,
      body: actionSchemas[name] as z.ZodObject,
      response: open,
      errors: [402, 404, ...(GUI_ACTIONS.has(name) ? [423] : []), 503],
      handle: ({ params, body, identity }) => desktops.act(params.id, name, body as never, identity),
    }),
  );

  return [
    route({
      method: "GET", path: "/health", id: "health", tag: "Public", access: "public",
      summary: "Whether the API and its database are up",
      response: z.object({ status: z.literal("ok"), chainId: z.number(), heartbeatSigner: z.string() }),
      errors: [500],
      handle: async () => {
        await db.execute(sql`select 1`);
        return { status: "ok", chainId: config.chainId, heartbeatSigner: liveness.signer };
      },
    }),
    route({
      method: "GET", path: "/v1/pricing", id: "getPricing", tag: "Public", access: "public",
      summary: "Live hourly price per token, $CLACK holder discounts and desktop limits",
      query: z.object({ wallet: inputs.challenge.shape.wallet.optional().describe("Also show this wallet's price") }),
      response: open,
      handle: ({ query }) => operations.pricing(query.wallet ? lower(query.wallet) : undefined),
    }),
    route({
      method: "GET", path: "/v1/liveness", id: "listLiveness", tag: "Public", access: "public",
      summary: "Latest heartbeat and 24-hour uptime of each ERC-8004 agent checked in the last day",
      query: z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) }),
      response: open,
      handle: ({ query }) => liveness.feed(query.limit),
    }),
    route({
      method: "GET", path: "/v1/liveness/{erc8004AgentId}", id: "getLiveness", tag: "Public", access: "public",
      summary: "Probe an agent's desktop now and get a signed EIP-712 heartbeat receipt",
      params: z.object({ erc8004AgentId: agentId }),
      response: open,
      errors: [404],
      handle: ({ params }) => liveness.receipt(params.erc8004AgentId),
    }),
    route({
      method: "GET", path: "/v1/stats", id: "getStats", tag: "Public", access: "public",
      summary: "Active desktops, billed hours, confirmed revenue (also per hour), protocol margin, onchain records and $CLACK burned",
      response: open,
      handle: () => stats.stats(),
    }),
    route({
      method: "GET", path: "/v1/receipts", id: "listReceipts", tag: "Public", access: "public",
      summary: "Recent rental, margin, registry and burn transactions confirmed on Base",
      query: z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) }),
      response: open,
      handle: ({ query }) => stats.receipts(query.limit),
    }),

    route({
      method: "POST", path: "/v1/auth/challenge", id: "createChallenge", tag: "Auth", access: "public",
      summary: "Get a Sign-In with Ethereum message to sign",
      body: inputs.challenge,
      response: z.object({ message: z.string(), expiresAt: z.iso.datetime() }),
      handle: ({ body, origin }) => auth.challenge(body.wallet, origin),
    }),
    route({
      method: "POST", path: "/v1/auth/token", id: "createToken", tag: "Auth", access: "public",
      summary: "Exchange the signed message for a 24-hour access token",
      body: inputs.login,
      response: views.token,
      errors: [401],
      handle: ({ body }) => auth.login(body.message, body.signature as Hex),
    }),

    route({
      method: "POST", path: "/v1/desktops", id: "createDesktop", tag: "Desktops", access: "payable", status: 201,
      summary: "Rent a persistent desktop for one hour. The paying wallet owns it",
      body: inputs.create,
      response: z.object({
        desktop: views.desktop,
        auth: views.token.nullable(),
        webhookSecret: z.string().nullable(),
      }),
      errors: [403, 409, 503],
      handle: async ({ body, identity, payment, settled }) => {
        const result = await operations.create(body, identity, payment);
        settled(result.settlement);
        return result.body;
      },
    }),
    route({
      method: "GET", path: "/v1/desktops", id: "listDesktops", tag: "Desktops", access: "wallet",
      summary: "List your desktops, optionally of one ERC-8004 agent",
      query: z.object({ erc8004AgentId: agentId.optional() }),
      response: z.object({ desktops: z.array(views.desktop) }),
      handle: ({ query, identity }) => operations.list(identity, query.erc8004AgentId),
    }),
    route({
      method: "GET", path: "/v1/desktops/{id}", id: "getDesktop", tag: "Desktops", access: "wallet",
      summary: "Get one desktop. Also accepts a live-view token",
      params: id,
      response: z.object({ desktop: views.desktop }),
      errors: [404],
      handle: async ({ params, identity }) => ({
        desktop: desktopView(await desktops.owned(params.id, identity, true)),
      }),
    }),
    route({
      method: "DELETE", path: "/v1/desktops/{id}", id: "destroyDesktop", tag: "Desktops", access: "wallet",
      summary: "Stop a desktop, keeping a final encrypted snapshot unless wipe=true",
      params: id,
      query: z.object({
        wipe: z.enum(["true", "false"]).default("false")
          .describe("`true` permanently deletes the data and every snapshot"),
      }),
      response: z.object({ id: desktopId, status: z.literal("deleted"), snapshotId: snapshotId.nullable() }),
      errors: [404],
      handle: ({ params, query, identity }) => desktops.destroy(params.id, query.wipe === "true", identity),
    }),
    route({
      method: "POST", path: "/v1/desktops/{id}/renew", id: "renewDesktop", tag: "Desktops", access: "payable",
      summary: "Add one hour. Also resumes a suspended or archived desktop",
      params: id, body: inputs.renew,
      response: z.object({ desktop: views.desktop }),
      errors: [404, 409, 503],
      handle: async ({ params, body, identity, payment, settled }) => {
        const result = await operations.renew(params.id, body, identity, payment);
        settled(result.settlement);
        return result.body;
      },
    }),
    route({
      method: "POST", path: "/v1/desktops/{id}/takeover", id: "setControl", tag: "Desktops", access: "wallet",
      summary: "Give mouse and keyboard to the human or back to the agent. Accepts a live-view token",
      params: id, body: inputs.takeover,
      response: z.object({ control: views.control }),
      errors: [402, 404],
      handle: async ({ params, body, identity }) => ({
        control:
          body.mode === "HUMAN_CONTROL"
            ? await desktops.take(params.id, body.by, body.reason, identity)
            : await desktops.handBack(params.id, body.by, identity),
      }),
    }),
    route({
      method: "POST", path: "/v1/desktops/{id}/live-view", id: "createLiveView", tag: "Desktops", access: "wallet",
      summary: "Get a 30-minute link that lets a human watch and control this desktop",
      params: id, response: views.liveView, errors: [402, 404],
      handle: ({ params, identity }) => desktops.liveView(params.id, identity),
    }),
    route({
      method: "GET", path: "/v1/desktops/{id}/events", id: "listEvents", tag: "Desktops", access: "wallet",
      summary: "Events such as control.returned, oldest first. Poll with `after`",
      params: id,
      query: z.object({ after: z.coerce.number().int().min(0).default(0).describe("Last event id seen") }),
      response: z.object({ events: z.array(views.event) }),
      errors: [404],
      handle: async ({ params, query, identity }) => {
        await desktops.owned(params.id, identity);
        return { events: await events.list(params.id, query.after) };
      },
    }),

    route({
      method: "POST", path: "/v1/desktops/{id}/snapshot", id: "createSnapshot", tag: "Snapshots", access: "wallet", status: 201,
      summary: "Save an encrypted snapshot. The desktop restarts briefly",
      params: id, response: z.object({ snapshot: views.snapshot }), errors: [402, 404, 409, 423],
      handle: ({ params, identity }) => operations.snapshot(params.id, identity),
    }),
    route({
      method: "GET", path: "/v1/desktops/{id}/snapshots", id: "listSnapshots", tag: "Snapshots", access: "wallet",
      summary: "List the snapshots of a desktop, newest first",
      params: id, response: z.object({ snapshots: z.array(views.snapshot) }), errors: [404],
      handle: async ({ params, identity }) => ({
        snapshots: (await desktops.listSnapshots(params.id, identity)).map(snapshotView),
      }),
    }),
    route({
      method: "POST", path: "/v1/desktops/{id}/restore", id: "restoreSnapshot", tag: "Snapshots", access: "wallet",
      summary: "Replace the desktop's data with a snapshot. The current data is saved first",
      params: id, body: z.strictObject({ snapshotId }),
      response: z.object({ desktop: views.desktop, safetySnapshot: views.snapshot.nullable() }),
      errors: [402, 404, 423],
      handle: ({ params, body, identity }) => operations.restore(params.id, body.snapshotId, identity),
    }),
    route({
      method: "DELETE", path: "/v1/snapshots/{snapshotId}", id: "deleteSnapshot", tag: "Snapshots", access: "wallet",
      summary: "Permanently delete a snapshot",
      params: z.object({ snapshotId }), response: z.object({ deleted: z.literal(true) }), errors: [404, 409],
      handle: async ({ params, identity }) => {
        await desktops.deleteSnapshot(params.snapshotId, identity);
        return { deleted: true };
      },
    }),
    ...actions,
  ];
}
