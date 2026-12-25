import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { z } from "zod";
import { DecryptStream, EncryptStream, newNoncePrefix } from "./archive.ts";
import { RuntimeError } from "./errors.ts";
import { assertDesktopId, assertSnapshotId, newSnapshotId } from "./ids.ts";
import type { AgentScope, KeyManager } from "./keys.ts";
import { KeyedMutex } from "./mutex.ts";

/** File layout: magic, u32 header length, JSON header, encrypted gzip'd tar. */
const MAGIC = Buffer.from("CLACKSNAP\x01", "latin1");
const MAX_HEADER = 64 * 1024;
const FILE_NAME = /^v(\d{6})-(snap-[0-9a-f]{32})\.clacksnap$/;

const headerSchema = z.object({
  snapshotId: z.string(),
  desktopId: z.string(),
  ownerId: z.string(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  noncePrefix: z.string(),
  wrappedKey: z.object({ iv: z.string(), ciphertext: z.string(), tag: z.string() }),
});
type Header = z.infer<typeof headerSchema>;

export interface SnapshotInfo {
  snapshotId: string;
  /** Desktop the snapshot was taken from. */
  desktopId: string;
  ownerId: string;
  /** Counts up from 1 for each desktop. */
  version: number;
  createdAt: string;
  sizeBytes: number;
}

interface Located {
  info: SnapshotInfo;
  header: Header;
  headerBytes: Buffer;
  path: string;
  bodyOffset: number;
}

/** Stores /data tar streams as versioned AES-256-GCM encrypted archives. */
export class SnapshotManager {
  readonly #root: string;
  readonly #keys: KeyManager;
  readonly #mutex = new KeyedMutex();

  constructor(options: { root: string; keys: KeyManager }) {
    this.#root = join(options.root, "snapshots");
    this.#keys = options.keys;
  }

  /** Encrypts a tar stream of /data into the desktop's next snapshot version. */
  createSnapshot(desktopId: string, scope: AgentScope, tar: Readable): Promise<SnapshotInfo> {
    assertDesktopId(desktopId);
    return this.#mutex.run(desktopId, async () => {
      const directory = join(this.#root, desktopId);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const snapshotId = newSnapshotId();
      const version = (await this.#latestVersion(directory)) + 1;
      const { dataKey, wrapped } = await this.#keys.createDataKey(context(snapshotId), scope);
      const noncePrefix = newNoncePrefix();
      const header: Header = {
        snapshotId,
        desktopId,
        ownerId: scope.ownerId,
        version,
        createdAt: new Date().toISOString(),
        noncePrefix: noncePrefix.toString("base64"),
        wrappedKey: wrapped,
      };
      const headerBytes = Buffer.from(JSON.stringify(header));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(headerBytes.length);

      const path = join(directory, `v${String(version).padStart(6, "0")}-${snapshotId}.clacksnap`);
      const partial = `${path}.partial`;
      try {
        const file = createWriteStream(partial, { mode: 0o600, flags: "wx", flush: true });
        file.write(Buffer.concat([MAGIC, length, headerBytes]));
        await pipeline(
          tar,
          createGzip({ level: 4 }),
          new EncryptStream({ key: dataKey, noncePrefix, header: headerBytes }),
          file,
        );
        // Only complete archives ever get the final name.
        await rename(partial, path);
      } catch (error) {
        await rm(partial, { force: true });
        throw error;
      }
      return toInfo(header, (await stat(path)).size);
    });
  }

  /**
   * Fully authenticates the archive, then passes its tar stream to `sink`.
   * Nothing is written anywhere if the archive is damaged or the secret is wrong.
   */
  async restoreSnapshot(
    snapshotId: string,
    scope: AgentScope,
    sink: (tar: Readable) => Promise<void>,
  ): Promise<SnapshotInfo> {
    const info = await this.verifySnapshot(snapshotId, scope);
    const output = new PassThrough();
    // The sink can fail before decryption attaches its own error handling.
    output.on("error", () => {});
    const decrypting = this.#decryptTo(snapshotId, scope, output);
    const consuming = sink(output);
    // Unblocks decryption if the sink gives up. Promise.all covers the reverse.
    consuming.catch((error: Error) => output.destroy(error));
    await Promise.all([decrypting, consuming]);
    return info;
  }

  /** Decrypts and authenticates the whole archive, discarding the contents. */
  async verifySnapshot(snapshotId: string, scope: AgentScope): Promise<SnapshotInfo> {
    const discard = new Writable({ write: (_chunk, _encoding, done) => done() });
    return this.#decryptTo(snapshotId, scope, discard);
  }

  async #decryptTo(snapshotId: string, scope: AgentScope, output: Writable): Promise<SnapshotInfo> {
    const found = await this.#locate(snapshotId);
    if (found.header.ownerId !== scope.ownerId) {
      throw new RuntimeError("forbidden", "Snapshot belongs to a different owner");
    }
    const key = await this.#keys.unwrapDataKey(found.header.wrappedKey, context(snapshotId), scope);
    const noncePrefix = Buffer.from(found.header.noncePrefix, "base64");
    await pipeline(
      createReadStream(found.path, { start: found.bodyOffset }),
      new DecryptStream({ key, noncePrefix, header: found.headerBytes }),
      createGunzip(),
      output,
    );
    return found.info;
  }

  async getSnapshot(snapshotId: string): Promise<SnapshotInfo> {
    return (await this.#locate(snapshotId)).info;
  }

  /** Oldest first. Snapshots outlive the desktop they were taken from. */
  async listSnapshots(desktopId: string): Promise<SnapshotInfo[]> {
    assertDesktopId(desktopId);
    const directory = join(this.#root, desktopId);
    const names = (await list(directory)).filter((name) => FILE_NAME.test(name)).sort();
    return Promise.all(names.map(async (name) => (await readHeader(join(directory, name))).info));
  }

  async deleteSnapshot(snapshotId: string, scope: AgentScope): Promise<void> {
    const found = await this.#locate(snapshotId);
    // Unwrapping proves the caller holds the owner's secret.
    await this.#keys.unwrapDataKey(found.header.wrappedKey, context(snapshotId), scope);
    await rm(found.path);
  }

  async #latestVersion(directory: string): Promise<number> {
    const versions = (await list(directory)).map((name) => Number(FILE_NAME.exec(name)?.[1] ?? 0));
    return Math.max(0, ...versions);
  }

  async #locate(snapshotId: string): Promise<Located> {
    assertSnapshotId(snapshotId);
    for (const desktopId of await list(this.#root)) {
      const directory = join(this.#root, desktopId);
      const name = (await list(directory)).find((n) => FILE_NAME.exec(n)?.[2] === snapshotId);
      if (!name) continue;
      const found = await readHeader(join(directory, name));
      if (found.header.snapshotId !== snapshotId) throw corrupt();
      return found;
    }
    throw new RuntimeError("not_found", `Snapshot ${snapshotId} not found`);
  }
}

const context = (snapshotId: string) => `snapshot:${snapshotId}`;
const corrupt = (cause?: unknown) =>
  new RuntimeError("snapshot_corrupt", "Snapshot header is not readable", { cause });

function toInfo(header: Header, sizeBytes: number): SnapshotInfo {
  const { snapshotId, desktopId, ownerId, version, createdAt } = header;
  return { snapshotId, desktopId, ownerId, version, createdAt, sizeBytes };
}

async function list(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function readHeader(path: string): Promise<Located> {
  const file = await open(path, "r");
  try {
    const prefix = Buffer.alloc(MAGIC.length + 4);
    await file.read(prefix, 0, prefix.length, 0);
    const length = prefix.readUInt32BE(MAGIC.length);
    if (!prefix.subarray(0, MAGIC.length).equals(MAGIC) || length > MAX_HEADER) throw corrupt();
    const headerBytes = Buffer.alloc(length);
    await file.read(headerBytes, 0, length, prefix.length);
    let header: Header;
    try {
      header = headerSchema.parse(JSON.parse(headerBytes.toString("utf8")));
    } catch (cause) {
      throw corrupt(cause);
    }
    const info = toInfo(header, (await file.stat()).size);
    return { info, header, headerBytes, path, bodyOffset: prefix.length + length };
  } finally {
    await file.close();
  }
}
