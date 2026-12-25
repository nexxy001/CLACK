import { beforeEach, describe, expect, it } from "vitest";
import { TakeoverService } from "../src/takeover.ts";
import { setup, type Harness, type Wallet } from "./harness.ts";

let h: Harness;
let owner: Wallet;
let id: string;
let takeover: TakeoverService;
beforeEach(async () => {
  h = await setup();
  owner = h.wallet();
  id = await h.desktop(owner);
  takeover = h.services.takeover;
});
const act = (name: string, body: object) => h.call("POST", `/v1/desktops/${id}/actions/${name}`, { as: owner, body });
const control = (mode: string, extra = {}) =>
  h.call("POST", `/v1/desktops/${id}/takeover`, { as: owner, body: { mode, ...extra } });
const eventTypes = async () => (await h.services.events.list(id)).map((e) => e.type);
const GUI: [string, object][] = [
  ["click", { x: 1, y: 1 }],
  ["type", { text: "a" }],
  ["key", { combo: "Return" }],
  ["scroll", { x: 1, y: 1, dy: 1 }],
];

describe("human takeover lock", () => {
  it("starts in AGENT_CONTROL", async () => {
    expect((await takeover.state(id)).mode).toBe("AGENT_CONTROL");
    for (const [name, body] of GUI) expect((await act(name, body)).status).toBe(200);
  });

  it("pauses GUI actions, but not screenshot and shell, until hand-back", async () => {
    const taken = await control("HUMAN_CONTROL", { reason: "2FA code" });
    expect(taken.body.control).toMatchObject({ mode: "HUMAN_CONTROL", reason: "2FA code" });
    const before = h.driver.calls.length;
    for (const [name, body] of GUI) {
      const refused = await act(name, body);
      expect(refused.status).toBe(423);
      expect(refused.body.error).toMatchObject({
        code: "human_takeover_active", control: { mode: "HUMAN_CONTROL", reason: "2FA code" },
      });
    }
    expect(h.driver.calls.length).toBe(before);
    expect((await act("screenshot", {})).status).toBe(200);
    expect((await act("shell", { command: "ls" })).status).toBe(200);
    expect((await h.call("POST", `/v1/desktops/${id}/snapshot`, { as: owner })).status).toBe(423);

    expect((await control("AGENT_CONTROL")).body.control).toMatchObject({ mode: "AGENT_CONTROL", reason: null });
    for (const [name, body] of GUI) expect((await act(name, body)).status).toBe(200);
    expect(await eventTypes()).toEqual(["control.taken", "control.returned"]);
  });

  it("waits for the running agent action before giving control to the human", async () => {
    let finish = () => {};
    h.driver.onAction = () => new Promise((resolve) => (finish = resolve));
    const typing = act("type", { text: "slow" });
    await expect.poll(() => h.driver.calls.includes("type:start")).toBe(true);
    let taken = false;
    const takes = control("HUMAN_CONTROL").then(() => (taken = true));
    // New actions are refused already, while the old one still runs.
    await expect.poll(async () => (await act("click", { x: 1, y: 1 })).status).toBe(423);
    expect(taken).toBe(false);
    finish();
    await takes;
    expect((await typing).status).toBe(200);
    expect(h.driver.calls.filter((c) => c.startsWith("click"))).toEqual([]);
  });

  it("does not wait forever for a stuck action", async () => {
    const impatient = new TakeoverService({ db: h.db, events: h.services.events, drainMs: 20 });
    let started = false;
    void impatient.runAgentAction(id, () => new Promise(() => (started = true)));
    await expect.poll(() => started).toBe(true);
    expect((await impatient.take(id, "human")).mode).toBe("HUMAN_CONTROL");
  });

  it("is idempotent: racing calls make one change and one event", async () => {
    await Promise.all([takeover.take(id, "human"), takeover.take(id, "agent"), takeover.take(id, "human")]);
    await Promise.all([takeover.handBack(id, "human"), takeover.handBack(id, "human")]);
    expect(await eventTypes()).toEqual(["control.taken", "control.returned"]);
  });

  it("tells open live views about every change", async () => {
    const seen: string[] = [];
    const unsubscribe = takeover.subscribe(id, (mode) => seen.push(mode));
    await takeover.take(id, "human");
    await takeover.handBack(id, "human");
    unsubscribe();
    await takeover.take(id, "human");
    expect(seen).toEqual(["HUMAN_CONTROL", "AGENT_CONTROL"]);
  });

  it("lets a live-view link control its own desktop and nothing else", async () => {
    const { body } = await h.call("POST", `/v1/desktops/${id}/live-view`, { as: owner });
    const ticket = new URL(body.websocketUrl).searchParams.get("ticket");
    const headers = { authorization: `Bearer ${ticket}` };
    const other = await h.desktop(owner);
    const takeUrl = (d: string) => `/v1/desktops/${d}/takeover`;
    const mode = { mode: "HUMAN_CONTROL" };
    expect((await h.call("POST", takeUrl(id), { headers, body: mode })).status).toBe(200);
    expect((await h.call("GET", `/v1/desktops/${id}`, { headers })).status).toBe(200);
    expect((await h.call("POST", takeUrl(other), { headers, body: mode })).status).toBe(403);
    expect((await h.call("GET", "/v1/desktops", { headers })).status).toBe(403);
    expect((await h.call("POST", "/v1/desktops", { headers })).status).toBe(403);
    expect((await h.call("DELETE", `/v1/desktops/${id}`, { headers })).status).toBe(403);
    const shell = { headers, body: { command: "id" } };
    expect((await h.call("POST", `/v1/desktops/${id}/actions/shell`, shell)).status).toBe(403);
  });
});
