import { expect, test } from "vitest";
import { KeyManager } from "../src/keys.ts";
import { alice, mallory, random } from "./helpers.ts";

const keys = new KeyManager(random(32));

test("data keys unwrap only with the same secret, owner, context and master key", async () => {
  const { dataKey, wrapped } = await keys.createDataKey("desktop:a", alice);
  expect(await keys.unwrapDataKey(wrapped, "desktop:a", alice)).toEqual(dataKey);
  const denied = /Cannot unlock/;
  await expect(keys.unwrapDataKey(wrapped, "desktop:a", mallory)).rejects.toThrow(denied);
  await expect(keys.unwrapDataKey(wrapped, "desktop:b", alice)).rejects.toThrow(denied);
  await expect(
    keys.unwrapDataKey(wrapped, "desktop:a", { ...alice, ownerId: "bob" }),
  ).rejects.toThrow(denied);
  await expect(
    new KeyManager(random(32)).unwrapDataKey(wrapped, "desktop:a", alice),
  ).rejects.toThrow(denied);
});

test("credentials are stable per desktop and differ between desktops", async () => {
  expect(await keys.controlToken("a")).toBe(await keys.controlToken("a"));
  expect(await keys.controlToken("a")).not.toBe(await keys.controlToken("b"));
  expect((await keys.controlToken("a")).length).toBeGreaterThanOrEqual(32);
  expect(await keys.vncPassword("a")).toHaveLength(8);
});

test("weak agent secrets are refused", async () => {
  await expect(keys.createDataKey("x", { ownerId: "a", secret: "short" })).rejects.toThrow(
    /at least 16/,
  );
});
