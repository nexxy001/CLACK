import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { PaymentRequired } from "@x402/core/types";
import { describe, expect, it } from "vitest";
import { onCleanup, setup, type Harness, type Wallet } from "./harness.ts";
import { sign } from "./pay.ts";

const TOOLS = [
  "create_desktop", "list_desktops", "screenshot", "click", "type", "key", "scroll", "shell", "snapshot",
  "restore_snapshot", "renew_desktop", "destroy_desktop", "get_live_view_url", "request_human_takeover",
  "get_liveness_receipt",
];

async function connect(h: Harness, as?: Wallet) {
  const url = h.app.server.listening
    ? `http://127.0.0.1:${(h.app.server.address() as { port: number }).port}`
    : await h.app.listen({ port: 0, host: "127.0.0.1" });
  const client = new Client({ name: "test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    ...(as ? { requestInit: { headers: as.headers } } : {}),
  });
  await client.connect(transport as Parameters<typeof client.connect>[0]);
  onCleanup(() => client.close());
  const call = async (name: string, args: object = {}, meta?: object) => {
    const result = await client.callTool({ name, arguments: { ...args }, ...(meta ? { _meta: { ...meta } } : {}) });
    return result as unknown as {
      isError?: boolean;
      content: { type: string; text?: string; data?: string }[];
      structuredContent: any;
      _meta?: Record<string, unknown>;
    };
  };
  return { client, call };
}

describe("MCP server", () => {
  it("exposes exactly the 15 tools with strict schemas", async () => {
    const h = await setup();
    const { client } = await connect(h);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOLS].sort());
    for (const tool of tools) {
      expect(tool.inputSchema, tool.name).toMatchObject({ type: "object", additionalProperties: false });
      expect(tool.description).toBeTruthy();
    }
  });

  it("runs a whole session: create, act, snapshot, restore, renew, destroy", async () => {
    const h = await setup();
    const owner = h.wallet();
    h.chain.agents.set(42n, owner.address);
    const { call } = await connect(h, owner);

    const created = await call("create_desktop", { erc8004AgentId: "42" });
    const desktopId = created.structuredContent.desktop.id as string;
    expect((await call("list_desktops")).structuredContent.desktops).toMatchObject([{ id: desktopId, erc8004AgentId: "42" }]);

    expect((await call("screenshot", { desktopId })).content[0]).toMatchObject({ type: "image", data: "aGk=" });
    for (const [name, args] of [
      ["click", { x: 5, y: 5 }], ["type", { text: "hi" }], ["key", { combo: "ctrl+l" }], ["scroll", { x: 1, y: 1, dy: 3 }],
    ] as const) expect((await call(name, { desktopId, ...args })).structuredContent, name).toEqual({ ok: true });
    expect((await call("shell", { desktopId, command: "ls" })).structuredContent).toMatchObject({ exitCode: 0, stdout: "ls" });

    const { snapshot } = (await call("snapshot", { desktopId })).structuredContent;
    h.driver.data.set(desktopId, "changed");
    const restored = await call("restore_snapshot", { desktopId, snapshotId: snapshot.id });
    expect(restored.structuredContent.safetySnapshot.kind).toBe("safety");
    expect(h.driver.data.get(desktopId)).toBe("fresh");

    const renewed = (await call("renew_desktop", { desktopId })).structuredContent.desktop;
    expect(Date.parse(renewed.leaseExpiresAt)).toBeGreaterThan(Date.now() + 3_600_000 * 1.9);
    expect((await call("get_liveness_receipt", { erc8004AgentId: "42" })).structuredContent).toMatchObject({ alive: true });

    const destroyed = (await call("destroy_desktop", { desktopId })).structuredContent;
    expect(destroyed).toMatchObject({ status: "deleted", snapshotId: expect.stringMatching(/^snap-/) });
    expect((await call("list_desktops")).structuredContent.desktops).toEqual([]);
  });

  it("asks a human for help and pauses the agent until they are done", async () => {
    const h = await setup({ WEB_PUBLIC_URL: "http://localhost:3000" });
    const owner = h.wallet();
    const desktopId = await h.desktop(owner);
    const { call } = await connect(h, owner);
    expect((await call("get_live_view_url", { desktopId })).structuredContent.viewerUrl).toMatch(/#ticket=/);

    const asked = (await call("request_human_takeover", { desktopId, reason: "Log in" })).structuredContent;
    expect(asked).toMatchObject({ control: { mode: "HUMAN_CONTROL", reason: "Log in" } });
    const paused = await call("click", { desktopId, x: 1, y: 1 });
    expect(paused.isError).toBe(true);
    expect(paused.structuredContent.error.code).toBe("human_takeover_active");

    const ticket = new URL(asked.liveView.websocketUrl).searchParams.get("ticket");
    await h.call("POST", `/v1/desktops/${desktopId}/takeover`, {
      headers: { authorization: `Bearer ${ticket}` }, body: { mode: "AGENT_CONTROL" },
    });
    expect((await call("click", { desktopId, x: 1, y: 1 })).structuredContent).toEqual({ ok: true });
  });

  it("rejects bad input, strangers and callers without a login", async () => {
    const h = await setup();
    const owner = h.wallet();
    const desktopId = await h.desktop(owner);
    const mine = await connect(h, owner);
    for (const args of [{ x: 1280, y: 0 }, { x: 1.5, y: 0 }, { x: 1, y: 1, extra: true }, { x: 1 }]) {
      expect((await mine.call("click", { desktopId, ...args })).isError, JSON.stringify(args)).toBe(true);
    }
    expect(h.driver.calls).toEqual([]);
    const stranger = await (await connect(h, h.wallet())).call("shell", { desktopId, command: "id" });
    expect(stranger.structuredContent.error.code).toBe("not_found");
    const anonymous = await (await connect(h)).call("shell", { desktopId, command: "id" });
    expect(anonymous.structuredContent.error.code).toBe("unauthorized");
  });

  it("sells desktops over the x402 MCP transport", async () => {
    const h = await setup({ X402_ENFORCE: "true" });
    const payer = h.wallet();
    const { call } = await connect(h);
    const quoted = await call("create_desktop");
    expect(quoted.isError).toBe(true);
    const required = quoted.structuredContent as PaymentRequired;
    expect(required).toMatchObject({ x402Version: 2, accepts: [{ amount: "100000" }] });
    const bought = await call("create_desktop", {}, { "x402/payment": await sign(required, payer) });
    expect(bought.structuredContent.desktop.ownerWallet).toBe(payer.address);
    expect(bought._meta?.["x402/payment-response"]).toMatchObject({ success: true });
  });
});
