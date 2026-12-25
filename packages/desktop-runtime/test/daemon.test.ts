import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { DesktopControlClient } from "../src/control-client.ts";
import type { ActionHandlers } from "../src/daemon/actions.ts";
import { createControlServer } from "../src/daemon/server.ts";
import type { ActionName } from "../src/protocol.ts";

const token = "t".repeat(43);
const calls: [string, unknown][] = [];
const record = (name: ActionName) => async (request: unknown) => {
  calls.push([name, request]);
  if (name === "key") throw new Error("xdotool failed: no display");
  return { ok: true } as never;
};
const names = ["screenshot", "click", "double_click", "drag", "scroll", "type", "key", "shell"] as const;
const actions = Object.fromEntries(names.map((n) => [n, record(n)])) as unknown as ActionHandlers;

const server = createControlServer({
  token,
  screen: { width: 1280, height: 800 },
  actions,
  health: async () => ({ ok: true, display: true, storage: true, chromium: true }),
});
let url: string;
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const post = (path: string, body: string, auth = `Bearer ${token}`) =>
  fetch(url + path, { method: "POST", body, headers: { authorization: auth } });

test("every action needs the bearer token; health does not", async () => {
  for (const name of names) {
    expect((await post(`/v1/${name}`, "{}", "Bearer nope")).status).toBe(401);
  }
  expect(calls).toEqual([]);
  expect((await fetch(`${url}/healthz`)).status).toBe(200);
});

test("the client reaches actions with defaults applied", async () => {
  const client = new DesktopControlClient(url, token);
  calls.length = 0;
  await client.click({ x: 1, y: 2 });
  await client.scroll({ x: 1, y: 2, dy: -3 });
  await client.shell({ command: "ls" });
  expect(calls).toEqual([
    ["click", { x: 1, y: 2, button: "left" }],
    ["scroll", { x: 1, y: 2, dx: 0, dy: -3 }],
    ["shell", { command: "ls", timeoutMs: 30_000 }],
  ]);
  await expect(client.key("Return")).rejects.toThrow(/no display/);
});

test.each([
  ["/v1/click", '{"x":1280,"y":0}'],
  ["/v1/click", '{"x":1.5,"y":0}'],
  ["/v1/click", '{"x":1,"y":1,"button":"4"}'],
  ["/v1/scroll", '{"x":1,"y":1}'],
  ["/v1/key", '{"combo":"--help"}'],
  ["/v1/key", '{"combo":"a b"}'],
  ["/v1/type", '{"text":""}'],
  ["/v1/shell", '{"command":"ls","timeoutMs":0}'],
  ["/v1/shell", "[]"],
  ["/v1/shell", "not json"],
])("rejects %s %s", async (path, body) => {
  calls.length = 0;
  expect((await post(path, body)).status).toBe(400);
  expect(calls).toEqual([]);
});

test("unknown paths and methods", async () => {
  expect((await post("/v1/constructor", "{}")).status).toBe(404);
  const headers = { authorization: `Bearer ${token}` };
  expect((await fetch(`${url}/v1/click`, { headers })).status).toBe(405);
  expect((await post("/v1/type", "x".repeat(1024 * 1024 + 1))).status).toBe(413);
});

test("a short token is refused at start-up", () => {
  expect(() => createControlServer({ token: "", actions } as never)).toThrow(/at least 32/);
});
