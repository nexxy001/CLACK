import { spawn } from "node:child_process";
import { chown, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MountSettings } from "dockerode";
import { RuntimeError } from "../errors.ts";
import { assertDesktopId } from "../ids.ts";
import type { AgentScope, KeyManager, WrappedKey } from "../keys.ts";
import { DATA_PATH, type StorageBackend } from "./backend.ts";

const DESKTOP_UID = 1000;
const COMMAND_TIMEOUT_MS = 30_000;

/** `input` goes to stdin so secrets never reach argv. */
export interface CommandOptions {
  input?: string;
  uid?: number;
}
export type CommandRunner = (
  file: string,
  args: string[],
  options?: CommandOptions,
) => Promise<void>;

export interface GocryptfsOptions {
  root: string;
  keys: KeyManager;
  run?: CommandRunner;
  /** Returns the contents of /proc/self/mountinfo. */
  readMounts?: () => Promise<string>;
  uid?: number;
  chown?: typeof chown;
}

/**
 * Encrypts each desktop's /data on the host. The container only ever sees the
 * decrypted mountpoint as a plain bind mount, so it needs no FUSE access.
 *
 * The host process must be root, but gocryptfs itself runs as the desktop user.
 * A gocryptfs that runs as root switches identity for every request, which
 * fails at random (EPERM) under parallel load and corrupts Chromium profiles.
 * Needs `user_allow_other` in /etc/fuse.conf so that Docker can see the mount.
 *
 *   <root>/desktops/<id>/key.json  wrapped data key
 *   <root>/desktops/<id>/cipher    gocryptfs ciphertext
 *   <root>/desktops/<id>/plain     mountpoint, empty while locked
 */
export class GocryptfsStorage implements StorageBackend {
  readonly mode = "gocryptfs";
  readonly #root: string;
  readonly #keys: KeyManager;
  readonly #run: CommandRunner;
  readonly #readMounts: () => Promise<string>;
  readonly #uid: number;
  readonly #chown: typeof chown;

  constructor(options: GocryptfsOptions) {
    this.#root = join(options.root, "desktops");
    this.#keys = options.keys;
    this.#run = options.run ?? runCommand;
    this.#readMounts = options.readMounts ?? (() => readFile("/proc/self/mountinfo", "utf8"));
    this.#uid = options.uid ?? process.getuid?.() ?? -1;
    this.#chown = options.chown ?? chown;
  }

  #gocryptfs(args: string[], dataKey: Buffer): Promise<void> {
    const input = `${dataKey.toString("hex")}\n`;
    return this.#run("gocryptfs", args, { input, uid: DESKTOP_UID });
  }

  #requireRoot(): void {
    if (this.#uid !== 0) {
      throw new RuntimeError("storage_failed", "ENCRYPTION_MODE=gocryptfs must run as root");
    }
  }

  #paths(desktopId: string) {
    assertDesktopId(desktopId);
    const base = join(this.#root, desktopId);
    return {
      base,
      key: join(base, "key.json"),
      cipher: join(base, "cipher"),
      plain: join(base, "plain"),
    };
  }

  async exists(desktopId: string): Promise<boolean> {
    try {
      await stat(this.#paths(desktopId).base);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async create(desktopId: string, scope: AgentScope): Promise<void> {
    this.#requireRoot();
    const paths = this.#paths(desktopId);
    if (await this.exists(desktopId)) {
      throw new RuntimeError("already_exists", `Storage for desktop ${desktopId} already exists`);
    }
    await mkdir(this.#root, { recursive: true, mode: 0o711 });
    await mkdir(paths.base, { mode: 0o711 });
    try {
      for (const directory of [paths.cipher, paths.plain]) {
        await mkdir(directory, { mode: 0o700 });
        await this.#chown(directory, DESKTOP_UID, DESKTOP_UID);
      }
      const { dataKey, wrapped } = await this.#keys.createDataKey(context(desktopId), scope);
      await writeFile(paths.key, JSON.stringify(wrapped), { mode: 0o600, flag: "wx" });
      await this.#gocryptfs(["-init", "-q", paths.cipher], dataKey);
      await this.unlock(desktopId, scope);
    } catch (error) {
      await this.destroy(desktopId).catch(() => {});
      throw error;
    }
  }

  async unlock(desktopId: string, scope: AgentScope): Promise<void> {
    const paths = this.#paths(desktopId);
    let wrapped: WrappedKey;
    try {
      wrapped = JSON.parse(await readFile(paths.key, "utf8")) as WrappedKey;
    } catch (cause) {
      throw new RuntimeError("not_found", `No storage key for desktop ${desktopId}`, { cause });
    }
    // Always unwrap, so a wrong secret is refused even if already mounted.
    const dataKey = await this.#keys.unwrapDataKey(wrapped, context(desktopId), scope);
    if (await this.#isMounted(paths.plain)) {
      try {
        await readdir(paths.plain); // Not stat, which the kernel may answer from cache.
        return;
      } catch {
        // gocryptfs died and left a dead mount behind. Replace it.
        await this.lock(desktopId);
      }
    }
    this.#requireRoot();
    const args = ["-q", "-allow_other", "-nosuid", "-nodev", paths.cipher, paths.plain];
    await this.#gocryptfs(args, dataKey);
    if (!(await this.#isMounted(paths.plain))) {
      throw new RuntimeError("storage_failed", "gocryptfs exited without mounting the filesystem");
    }
  }

  async lock(desktopId: string): Promise<void> {
    const { plain } = this.#paths(desktopId);
    if (await this.#isMounted(plain)) await this.#run("fusermount3", ["-u", plain]);
  }

  async destroy(desktopId: string): Promise<void> {
    const paths = this.#paths(desktopId);
    await this.lock(desktopId);
    // Deleting the key first makes any surviving ciphertext unreadable.
    await rm(paths.key, { force: true });
    await rm(paths.base, { recursive: true, force: true });
  }

  mount(desktopId: string): MountSettings {
    // `Mounts` binds fail when the source is missing, unlike `Binds`.
    return { Type: "bind", Source: this.#paths(desktopId).plain, Target: DATA_PATH };
  }

  async #isMounted(path: string): Promise<boolean> {
    return isGocryptfsMount(await this.#readMounts(), path);
  }
}

const context = (desktopId: string) => `desktop:${desktopId}`;

export function isGocryptfsMount(mountinfo: string, path: string): boolean {
  return mountinfo.split("\n").some((line) => {
    const [mount, filesystem] = line.split(" - ");
    // mountinfo escapes space, tab, newline and backslash as octal.
    const target = mount
      ?.split(" ")[4]
      ?.replace(/\\(\d{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    return target === path && filesystem?.startsWith("fuse.gocryptfs ") === true;
  });
}

const runCommand: CommandRunner = (file, args, { input, uid } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: ["pipe", "ignore", "pipe"],
      timeout: COMMAND_TIMEOUT_MS,
      ...(uid === undefined ? {} : { uid, gid: uid }),
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
    child.on("error", (cause) =>
      reject(new RuntimeError("storage_failed", `Cannot run ${file}: ${cause.message}`, { cause })),
    );
    // `exit`, not `close`: the mounted filesystem lives on in the background and
    // may keep the pipes open.
    child.on("exit", (code) => {
      child.stderr.destroy();
      if (code === 0) resolve();
      else reject(new RuntimeError("storage_failed", `${file} exited with ${code}: ${stderr.trim()}`));
    });
  });
