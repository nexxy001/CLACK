import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { CHUNK_SIZE, DecryptStream, EncryptStream, newNoncePrefix } from "../src/archive.ts";
import { KeyManager } from "../src/keys.ts";
import { SnapshotManager } from "../src/snapshots.ts";
import { alice, collect, mallory, random, streamOf, tempDir } from "./helpers.ts";

const TAG = 16;

describe("encrypted stream", () => {
  const options = { key: random(32), noncePrefix: newNoncePrefix(), header: Buffer.from("header") };
  const encrypt = (data: Buffer) => collect(streamOf(data).pipe(new EncryptStream(options)));
  const decrypt = async (data: Buffer, overrides = {}) => {
    const stream = new DecryptStream({ ...options, ...overrides });
    return collect(streamOf(data).pipe(stream));
  };

  test.each([0, 1, CHUNK_SIZE - 1, CHUNK_SIZE, CHUNK_SIZE + 1, 3 * CHUNK_SIZE])(
    "round-trips %i bytes",
    async (size) => {
      const data = random(size);
      const sealed = await encrypt(data);
      expect(sealed.length).toBe(size + TAG * Math.max(1, Math.ceil(size / CHUNK_SIZE)));
      expect((await decrypt(sealed)).equals(data)).toBe(true);
    },
  );

  test("detects tampering, truncation, reordering and header changes", async () => {
    const sealed = await encrypt(random(3 * CHUNK_SIZE));
    const frame = CHUNK_SIZE + TAG;
    const flipped = Buffer.from(sealed);
    flipped[100]! ^= 1;
    const swapped = Buffer.concat([
      sealed.subarray(frame, 2 * frame),
      sealed.subarray(0, frame),
      sealed.subarray(2 * frame),
    ]);
    for (const bad of [
      flipped,
      swapped,
      sealed.subarray(0, 2 * frame), // cut exactly on a chunk boundary
      sealed.subarray(0, sealed.length - 1),
      Buffer.alloc(0),
    ]) {
      await expect(decrypt(bad)).rejects.toThrow(/corrupt/);
    }
    await expect(decrypt(sealed, { header: Buffer.from("other") })).rejects.toThrow(/corrupt/);
  });
});

describe("snapshot lifecycle", () => {
  async function setup() {
    const root = await tempDir();
    const keys = new KeyManager(random(32));
    return { root, keys, snapshots: new SnapshotManager({ root, keys }) };
  }
  const file = async (root: string, desktopId: string) => {
    const directory = join(root, "snapshots", desktopId);
    const [name] = await readdir(directory);
    return join(directory, name!);
  };

  test("restores exactly what was saved, and stores no plaintext", async () => {
    const { root, snapshots } = await setup();
    const data = Buffer.concat([Buffer.from("cookie=super-secret"), random(2_500_000)]);
    const saved = await snapshots.createSnapshot("desk-1", alice, streamOf(data));
    expect(saved).toMatchObject({ desktopId: "desk-1", ownerId: "alice", version: 1 });
    const raw = await readFile(await file(root, "desk-1"));
    expect(saved.sizeBytes).toBe(raw.length);
    expect(raw.includes("super-secret")).toBe(false);
    expect(raw.includes(alice.secret)).toBe(false);

    let restored = Buffer.alloc(0);
    const info = await snapshots.restoreSnapshot(saved.snapshotId, alice, async (tar) => {
      restored = await collect(tar);
    });
    expect(info).toEqual(saved);
    expect(restored.equals(data)).toBe(true);
  });

  test("numbers versions per desktop, even when taken concurrently", async () => {
    const { snapshots } = await setup();
    const take = (id: string) => snapshots.createSnapshot(id, alice, streamOf(random(10)));
    await Promise.all([take("desk-1"), take("desk-1"), take("desk-1"), take("desk-2")]);
    const versions = async (id: string) => (await snapshots.listSnapshots(id)).map((s) => s.version);
    expect(await versions("desk-1")).toEqual([1, 2, 3]);
    expect(await versions("desk-2")).toEqual([1]);
    expect(await versions("desk-3")).toEqual([]);
  });

  test("a wrong secret cannot restore or delete", async () => {
    const { snapshots } = await setup();
    const { snapshotId } = await snapshots.createSnapshot("desk-1", alice, streamOf(random(10)));
    let sinkCalled = false;
    const sink = async () => void (sinkCalled = true);
    await expect(snapshots.restoreSnapshot(snapshotId, mallory, sink)).rejects.toThrow(/unlock/);
    await expect(
      snapshots.restoreSnapshot(snapshotId, { ...alice, ownerId: "bob" }, sink),
    ).rejects.toThrow(/different owner/);
    expect(sinkCalled).toBe(false);
    await expect(snapshots.deleteSnapshot(snapshotId, mallory)).rejects.toThrow(/unlock/);
    await snapshots.deleteSnapshot(snapshotId, alice);
    await expect(snapshots.getSnapshot(snapshotId)).rejects.toThrow(/not found/);
  });

  test("a damaged archive never reaches the sink", async () => {
    const { root, snapshots } = await setup();
    const { snapshotId } = await snapshots.createSnapshot(
      "desk-1",
      alice,
      streamOf(random(2 * CHUNK_SIZE)),
    );
    const path = await file(root, "desk-1");
    const raw = await readFile(path);
    raw[raw.length - 1]! ^= 1; // Only the very last chunk is bad.
    await writeFile(path, raw);
    let sinkCalled = false;
    await expect(
      snapshots.restoreSnapshot(snapshotId, alice, async () => void (sinkCalled = true)),
    ).rejects.toThrow(/corrupt/);
    expect(sinkCalled).toBe(false);
  });

  test("a failed source leaves nothing behind", async () => {
    const { root, snapshots } = await setup();
    const broken = Readable.from(
      (async function* () {
        yield random(1000);
        throw new Error("docker went away");
      })(),
    );
    await expect(snapshots.createSnapshot("desk-1", alice, broken)).rejects.toThrow(/went away/);
    expect(await readdir(join(root, "snapshots", "desk-1"))).toEqual([]);
  });

  test("a sink that gives up early fails the restore instead of hanging", async () => {
    const { snapshots } = await setup();
    const { snapshotId } = await snapshots.createSnapshot(
      "desk-1",
      alice,
      streamOf(random(3 * CHUNK_SIZE)),
    );
    await expect(
      snapshots.restoreSnapshot(snapshotId, alice, async () => {
        throw new Error("container removed");
      }),
    ).rejects.toThrow(/container removed/);
  });

  test("ids cannot escape the storage root", async () => {
    const { snapshots } = await setup();
    await expect(snapshots.listSnapshots("../../etc")).rejects.toThrow(/Invalid desktop id/);
    await expect(snapshots.getSnapshot("../x")).rejects.toThrow(/Invalid snapshot id/);
  });
});
