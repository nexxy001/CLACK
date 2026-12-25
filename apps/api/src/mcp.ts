import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { PaymentPayload } from "@x402/core/types";
import { MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY } from "@x402/mcp";
import { z } from "zod";
import { actionSchemas, SCREEN, type ActionName } from "./actions.ts";
import type { Identity } from "./auth.ts";
import { PaymentRequiredError, toApiError } from "./errors.ts";
import { agentId, desktopId, inputs, snapshotId } from "./http/schemas.ts";
import type { Operations } from "./operations.ts";
import type { Services } from "./services.ts";

const text = (value: object): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  structuredContent: value as Record<string, unknown>,
});

/** Errors are results, so that the model can read them and react. */
function errorResult(error: unknown): CallToolResult {
  // The x402 MCP transport expects the quote itself as the result.
  if (error instanceof PaymentRequiredError) return { ...text(error.paymentRequired), isError: true };
  const { code, message, details, status } = toApiError(error);
  if (status >= 500) console.error("mcp:", error);
  return { ...text({ error: { code, message, ...details } }), isError: true };
}

const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const ACT: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const DESTROY: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const PAUSES = " Returns human_takeover_active while a human is in control.";

/** An MCP server acting for one caller. Cheap, so one is made per request. */
export function createMcpServer(
  services: Services,
  operations: Operations,
  identity: Identity | undefined,
): McpServer {
  const { desktops, liveness } = services;
  const server = new McpServer(
    { name: "clack", version: "0.1.0" },
    {
      instructions:
        `CLACK rents persistent Linux desktops (${SCREEN.width}x${SCREEN.height}, Chromium). ` +
        "Create one, then take a screenshot before and after acting. Files under /data and browser logins persist. " +
        "For a login or 2FA wall call request_human_takeover, give the link to a human, and retry once they are done.",
    },
  );

  const tool = <S extends z.ZodObject>(
    name: string,
    description: string,
    inputSchema: S,
    annotations: ToolAnnotations,
    run: (input: z.output<S>, payment: PaymentPayload | undefined) => Promise<CallToolResult>,
  ) => {
    server.registerTool(
      name,
      { description, inputSchema: inputSchema as z.ZodObject, annotations },
      async (input, extra) => {
        try {
          const payment = extra._meta?.[MCP_PAYMENT_META_KEY] as PaymentPayload | undefined;
          return await run(input as z.output<S>, payment);
        } catch (error) {
          return errorResult(error);
        }
      },
    );
  };
  const paid = ({ body, settlement }: Awaited<ReturnType<Operations["create" | "renew"]>>) => ({
    ...text(body),
    ...(settlement ? { _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: settlement } } : {}),
  });
  const one = z.strictObject({ desktopId });

  tool(
    "create_desktop",
    "Rent a persistent desktop for one hour. Paid with x402; you are charged once it has started.",
    inputs.create,
    ACT,
    async (input, payment) => paid(await operations.create(input, identity, payment)),
  );
  tool(
    "list_desktops",
    "List your desktops with their status, lease and who is in control.",
    z.strictObject({ erc8004AgentId: agentId.optional() }),
    READ,
    async (input) => text(await operations.list(identity, input.erc8004AgentId)),
  );

  const action = <A extends ActionName>(name: A, description: string, annotations: ToolAnnotations) =>
    tool(name, description, actionSchemas[name].extend({ desktopId }), annotations, async (input) => {
      const { desktopId: id, ...rest } = input as { desktopId: string };
      const result = await desktops.act(id, name, rest as never, identity);
      if (name !== "screenshot" || !("data" in result)) return text(result);
      const { data, mimeType, ...info } = result as { data: string; mimeType: string };
      return {
        content: [{ type: "image", data, mimeType }],
        structuredContent: { ...info, mimeType },
      };
    });
  action("screenshot", "See the desktop. Works during a human takeover too.", { ...READ, readOnlyHint: true });
  action("click", `Click a point on the screen.${PAUSES}`, ACT);
  action("type", `Type text into the focused field.${PAUSES}`, ACT);
  action("key", `Press a key or combination, such as Return or ctrl+l.${PAUSES}`, ACT);
  action("scroll", `Scroll at a point on the screen.${PAUSES}`, ACT);
  action("shell", "Run a bash command in the desktop. Save files under /data to keep them.", {
    ...ACT,
    destructiveHint: true,
  });

  tool(
    "snapshot",
    "Save an encrypted snapshot of all files and browser logins. The desktop restarts briefly.",
    one,
    ACT,
    async (input) => text(await operations.snapshot(input.desktopId, identity)),
  );
  tool(
    "restore_snapshot",
    "Replace a desktop's data with a snapshot. The current data is saved as a safety snapshot first.",
    z.strictObject({ desktopId, snapshotId }),
    DESTROY,
    async (input) => text(await operations.restore(input.desktopId, input.snapshotId, identity)),
  );
  tool(
    "renew_desktop",
    "Add one hour to a desktop, or resume a suspended one with its data. Paid with x402.",
    inputs.renew.extend({ desktopId }),
    ACT,
    async ({ desktopId: id, ...input }, payment) =>
      paid(await operations.renew(id, input, identity, payment)),
  );
  tool(
    "destroy_desktop",
    "Stop a desktop for good. Keeps a final encrypted snapshot unless wipe is true.",
    z.strictObject({
      desktopId,
      wipe: z.boolean().default(false).describe("Permanently delete the data and every snapshot"),
    }),
    DESTROY,
    async (input) => text(await desktops.destroy(input.desktopId, input.wipe, identity)),
  );
  tool(
    "get_live_view_url",
    "Get a 30-minute link that lets a human watch this desktop. Anyone with the link can also take control.",
    one,
    READ,
    async (input) => text(await desktops.liveView(input.desktopId, identity)),
  );
  tool(
    "request_human_takeover",
    "Pause your own mouse and keyboard and get a link for a human to log in or complete 2FA. " +
      "Your GUI tools work again once they hand control back.",
    z.strictObject({
      desktopId,
      reason: z.string().max(500).optional().describe("What the human should do"),
    }),
    ACT,
    async (input) => {
      // The link first: if that fails, the agent is not left locked out.
      const liveView = await desktops.liveView(input.desktopId, identity);
      const control = await desktops.take(input.desktopId, "agent", input.reason, identity);
      return text({ control, liveView });
    },
  );
  tool(
    "get_liveness_receipt",
    "Probe an ERC-8004 agent's desktop now and get a signed proof of the result. Free.",
    z.strictObject({ erc8004AgentId: agentId }),
    READ,
    async (input) => text(await liveness.receipt(input.erc8004AgentId)),
  );
  return server;
}
