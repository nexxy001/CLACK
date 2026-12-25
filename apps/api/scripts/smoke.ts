/**
 * Drives the running stack end to end: real API, Postgres and desktop container.
 * Start the API with X402_ENFORCE=false first, then `pnpm api:smoke`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import WebSocket from "ws";

const api = process.env["API_URL"] ?? "http://127.0.0.1:8402";
const step = (message: string) => console.log(`✓ ${message}`);

async function call(method: string, path: string, body?: object, token?: string) {
  const response = await fetch(api + path, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: (await response.json()) as any };
}

for (const path of ["/health", "/v1/pricing", "/v1/stats", "/v1/receipts", "/openapi.json"]) {
  assert.equal((await call("GET", path)).status, 200, path);
}
step("public endpoints answer");

const account = privateKeyToAccount(generatePrivateKey()); // Throwaway wallet.
const { message } = (await call("POST", "/v1/auth/challenge", { wallet: account.address })).body;
const signature = await account.signMessage({ message });
const token = (await call("POST", "/v1/auth/token", { message, signature })).body.accessToken as string;
assert.ok(token);
step("signed in with a wallet");

const client = new Client({ name: "clack-smoke", version: "1" });
const transport = new StreamableHTTPClientTransport(new URL(`${api}/mcp`), {
  requestInit: { headers: { authorization: `Bearer ${token}` } },
});
await client.connect(transport as Parameters<typeof client.connect>[0]);
assert.equal((await client.listTools()).tools.length, 15);
step("MCP connected, 15 tools");

async function tool(name: string, args: object = {}) {
  const options = { timeout: 180_000 };
  const result = (await client.callTool({ name, arguments: { ...args } }, undefined, options)) as any;
  return { error: result.isError ? result.structuredContent.error : undefined, ...result };
}
async function ok(name: string, args: object = {}) {
  const result = await tool(name, args);
  assert.ok(!result.isError, `${name}: ${JSON.stringify(result.content)}`);
  return result;
}

const desktopId = (await ok("create_desktop")).structuredContent.desktop.id as string;
step(`desktop ${desktopId} is running`);
try {
  const shot = Buffer.from((await ok("screenshot", { desktopId })).content[0].data, "base64");
  assert.equal(shot.subarray(1, 4).toString(), "PNG");
  step(`screenshot (${shot.length} bytes)`);

  await ok("key", { desktopId, combo: "ctrl+l" });
  await ok("type", { desktopId, text: "about:blank" });
  await ok("key", { desktopId, combo: "Return" });
  await ok("click", { desktopId, x: 640, y: 400 });
  await ok("scroll", { desktopId, x: 640, y: 400, dy: 2 });
  await ok("shell", { desktopId, command: "echo one > /data/home/proof" });
  step("click, type, key, scroll and shell");

  const takeover = await ok("request_human_takeover", { desktopId, reason: "smoke test" });
  assert.equal((await tool("click", { desktopId, x: 1, y: 1 })).error.code, "human_takeover_active");
  const url = new URL(takeover.structuredContent.liveView.websocketUrl);
  url.host = new URL(api).host;
  const viewer = new WebSocket(url, "binary");
  let received = Buffer.alloc(0);
  viewer.on("message", (data) => (received = Buffer.concat([received, data as Buffer])));
  const wait = async (length: number) => {
    for (let i = 0; i < 100 && received.length < length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(received.length >= length, `live view sent ${received.length} of ${length} bytes`);
    const value = received.subarray(0, length);
    received = received.subarray(length);
    return value;
  };
  await wait(12);
  viewer.send("RFB 003.008\n");
  await wait(2);
  viewer.send(Buffer.from([1]));
  await wait(4);
  viewer.send(Buffer.from([1]));
  const init = await wait(24);
  assert.deepEqual([init.readUInt16BE(0), init.readUInt16BE(2)], [1280, 800]);
  await wait(init.readUInt32BE(20));
  viewer.send(Buffer.from([3, 0, 0, 0, 0, 0, 5, 0, 3, 32])); // Ask for the whole screen.
  await wait(100_000);
  viewer.close();
  step("live view streams real pixels");
  const ticket = url.searchParams.get("ticket") as string;
  await call("POST", `/v1/desktops/${desktopId}/takeover`, { mode: "AGENT_CONTROL" }, ticket);
  await ok("click", { desktopId, x: 1, y: 400 });
  step("human takeover pauses the agent, hand-back resumes it");

  const { snapshot } = (await ok("snapshot", { desktopId })).structuredContent;
  await ok("shell", { desktopId, command: "echo two > /data/home/proof" });
  await ok("restore_snapshot", { desktopId, snapshotId: snapshot.id });
  const proof = await ok("shell", { desktopId, command: "cat /data/home/proof" });
  assert.equal(proof.structuredContent.stdout.trim(), "one");
  step("snapshot and restore");

  await ok("renew_desktop", { desktopId });
  assert.ok((await call("GET", "/v1/stats")).body.activeDesktops >= 1);
  step("renewed; stats count the desktop");
} finally {
  await ok("destroy_desktop", { desktopId, wipe: true });
  await client.close();
}
step("destroyed and wiped");
console.log("Smoke test passed.");
