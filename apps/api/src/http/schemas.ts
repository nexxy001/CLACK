import { isAddress } from "viem";
import { z } from "zod";
import type { Desktop, Snapshot } from "../desktops.ts";

const address = z
  .string()
  .refine((value) => isAddress(value, { strict: false }), "must be a 0x address")
  .meta({ pattern: "^0x[0-9a-fA-F]{40}$" });
export const desktopId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{2,47}$/)
  .describe("Desktop id");
export const snapshotId = z
  .string()
  .regex(/^snap-[0-9a-f]{32}$/)
  .describe("Snapshot id");
export const agentId = z
  .string()
  .regex(/^(0|[1-9]\d{0,76})$/)
  .describe("ERC-8004 agent id, as a decimal string");
const paymentToken = z
  .enum(["USDC", "NVDAc", "ANTc"])
  .describe("Quote only this token. All available tokens are quoted by default");
const payerWallet = address.describe("Wallet that will pay. Its $CLACK balance sets the discount");

export const inputs = {
  challenge: z.strictObject({ wallet: address }),
  login: z.strictObject({
    message: z.string().max(4000).describe("The exact message from /v1/auth/challenge"),
    signature: z.string().max(20_000).regex(/^0x[0-9a-fA-F]+$/),
  }),
  create: z.strictObject({
    erc8004AgentId: agentId.optional(),
    paymentToken: paymentToken.optional(),
    snapshotId: snapshotId.optional().describe("Start from one of your snapshots"),
    webhookUrl: z.url().max(2000).optional().describe("Receives signed desktop events"),
    payerWallet: payerWallet.optional(),
  }),
  renew: z.strictObject({ paymentToken: paymentToken.optional(), payerWallet: payerWallet.optional() }),
  takeover: z.strictObject({
    mode: z.enum(["HUMAN_CONTROL", "AGENT_CONTROL"]),
    reason: z.string().max(500).optional().describe("Shown to the human, e.g. `Enter the 2FA code`"),
    by: z.enum(["human", "agent"]).default("human").describe("Who is asking; recorded in the event"),
  }),
};

const time = z.iso.datetime();
const controlMode = z.enum(["AGENT_CONTROL", "HUMAN_CONTROL"]);
export const views = {
  desktop: z.object({
    id: desktopId,
    status: z.enum(["provisioning", "running", "suspended", "archived", "deleted", "failed"]),
    ownerWallet: z.string(),
    erc8004AgentId: agentId.nullable(),
    leaseExpiresAt: time.nullable(),
    control: z.object({ mode: controlMode, reason: z.string().nullable(), changedAt: time.nullable() }),
    webhookUrl: z.string().nullable(),
    createdAt: time,
  }),
  snapshot: z.object({
    id: snapshotId,
    desktopId,
    version: z.number().int(),
    kind: z.enum(["manual", "safety", "archive"]),
    sizeBytes: z.number().int(),
    createdAt: time,
  }),
  control: z.object({ mode: controlMode, reason: z.string().nullable(), changedAt: time.nullable() }),
  token: z.object({ accessToken: z.string(), wallet: z.string(), expiresAt: time }),
  liveView: z.object({
    websocketUrl: z.string(),
    viewerUrl: z.string().nullable(),
    expiresAt: time,
  }),
  event: z.object({
    id: z.number().int(),
    type: z.string(),
    data: z.record(z.string(), z.unknown()),
    createdAt: time,
  }),
};

export function desktopView(row: Desktop): z.output<typeof views.desktop> {
  return {
    id: row.id,
    status: row.status,
    ownerWallet: row.ownerWallet,
    erc8004AgentId: row.erc8004AgentId,
    leaseExpiresAt: row.leaseExpiresAt?.toISOString() ?? null,
    control: {
      mode: row.controlMode,
      reason: row.controlReason,
      changedAt: row.controlChangedAt?.toISOString() ?? null,
    },
    webhookUrl: row.webhookUrl,
    createdAt: row.createdAt.toISOString(),
  };
}

export function snapshotView(row: Snapshot): z.output<typeof views.snapshot> {
  const { id, desktopId, version, kind, sizeBytes, createdAt } = row;
  return { id, desktopId, version, kind, sizeBytes, createdAt: createdAt.toISOString() };
}
