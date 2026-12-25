import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { KeyManager } from "../src/keys.ts";
import { GocryptfsStorage, isGocryptfsMount } from "../src/storage/gocryptfs.ts";
import { alice, mallory, random, tempDir } from "./helpers.ts";

/** Stands in for the gocryptfs binary by tracking what is mounted. */
async function setup(uid = 0) {
  const root = await tempDir();
  const calls: { file: string; args: string[]; input: string | undefined; uid: number | undefined }[] = [];
  const mounted = new Set<string>();
  const owned: unknown[][] = [];
  const storage = new GocryptfsStorage({
    root,
    uid,
    chown: async (...args) => void owned.push(args),
    keys: new KeyManager(random(32)),
    readMounts: async () =>
      [...mounted].map((p) => `36 35 0:50 / ${p} rw - fuse.gocryptfs c rw`).join("\n"),
    run: async (file, args, { input, uid } = {}) => {
      calls.push({ file, args, input, uid });
      if (file === "fusermount3") mounted.delete(args.at(-1)!);
      else if (!args.includes("-init")) mounted.add(args.at(-1)!);
    },
  });
  return { root, storage, calls, mounted, owned };
}

test("create, lock, unlock and destroy", async () => {
  const { root, storage, calls, mounted } = await setup();
  await storage.create("desk-1", alice);
  const base = join(root, "desktops", "desk-1");
  expect(storage.mount("desk-1")).toEqual({
    Type: "bind",
    Source: join(base, "plain"),
    Target: "/data",
  });
  expect(mounted.size).toBe(1);
  await expect(storage.create("desk-1", alice)).rejects.toThrow(/already exists/);

  await storage.lock("desk-1");
  expect(mounted.size).toBe(0);
  await storage.unlock("desk-1", alice);
  await storage.unlock("desk-1", alice); // Already mounted: no second mount.
  expect(calls.map((c) => c.file)).toEqual(["gocryptfs", "gocryptfs", "fusermount3", "gocryptfs"]);

  await storage.destroy("desk-1");
  expect(mounted.size).toBe(0);
  await expect(stat(base)).rejects.toThrow(/ENOENT/);
});

test("the data key is only passed on stdin and stored wrapped", async () => {
  const { root, storage, calls } = await setup();
  await storage.create("desk-1", alice);
  const [init, mount] = calls;
  const password = init!.input!.trim();
  expect(password).toMatch(/^[0-9a-f]{64}$/);
  expect(mount!.input).toBe(init!.input);
  expect(JSON.stringify(calls.map((c) => c.args))).not.toContain(password);
  const stored = await readFile(join(root, "desktops", "desk-1", "key.json"), "utf8");
  expect(stored).not.toContain(password);
  expect(stored).not.toContain(Buffer.from(password, "hex").toString("base64"));
});

test("a wrong secret is refused, mounted or not", async () => {
  const { storage, mounted } = await setup();
  await storage.create("desk-1", alice);
  await expect(storage.unlock("desk-1", mallory)).rejects.toThrow(/Cannot unlock/);
  await storage.lock("desk-1");
  await expect(storage.unlock("desk-1", mallory)).rejects.toThrow(/Cannot unlock/);
  expect(mounted.size).toBe(0);
});

test("gocryptfs runs as the desktop user, which owns its folders", async () => {
  const { root, storage, calls, owned } = await setup();
  await storage.create("desk-1", alice);
  const base = join(root, "desktops", "desk-1");
  expect(owned).toEqual([
    [join(base, "cipher"), 1000, 1000],
    [join(base, "plain"), 1000, 1000],
  ]);
  expect(calls.map((c) => c.uid)).toEqual([1000, 1000]);
});

test("replaces a mount whose gocryptfs process died", async () => {
  const { root, storage, calls } = await setup();
  await storage.create("desk-1", alice);
  // Any stat failure on the mountpoint counts, as ENOTCONN would.
  await rm(join(root, "desktops", "desk-1", "plain"), { recursive: true });
  calls.length = 0;
  await storage.unlock("desk-1", alice);
  expect(calls.map((c) => c.file)).toEqual(["fusermount3", "gocryptfs"]);
});

test("refuses to run without root", async () => {
  const { storage, calls } = await setup(1001);
  await expect(storage.create("desk-1", alice)).rejects.toThrow(/must run as root/);
  expect(calls).toEqual([]);
});

test("recognises only gocryptfs mounts, including escaped paths", () => {
  const line = "36 35 0:50 / /srv/my\\040data rw - fuse.gocryptfs /c rw";
  expect(isGocryptfsMount(line, "/srv/my data")).toBe(true);
  expect(isGocryptfsMount(line, "/srv/my")).toBe(false);
  expect(isGocryptfsMount("36 35 0:50 / /srv/x rw - ext4 /dev/sda rw", "/srv/x")).toBe(false);
});
