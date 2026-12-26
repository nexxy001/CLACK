import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import Docker, { type ContainerCreateOptions, type ContainerInspectInfo } from "dockerode";
import type { DesktopResources, EncryptionMode, RuntimeConfig } from "./config.ts";
import { DesktopControlClient } from "./control-client.ts";
import type {
  CreateDesktopOptions,
  DesktopInfo,
  RestoreOptions,
  RestoreResult,
  RuntimeDriver,
  VncEndpoint,
} from "./driver.ts";
import { RuntimeError } from "./errors.ts";
import { assertDesktopId, newDesktopId } from "./ids.ts";
import { KeyManager, safeEqual, type AgentScope } from "./keys.ts";
import { KeyedMutex } from "./mutex.ts";
import { CONTROL_PORT, VNC_WS_PORT } from "./protocol.ts";
import { seccompProfile } from "./seccomp.ts";
import { SnapshotManager, type SnapshotInfo } from "./snapshots.ts";
import { DATA_PATH, type StorageBackend } from "./storage/backend.ts";
import { DevLocalStorage, isNotFound } from "./storage/dev-local.ts";
import { GocryptfsStorage } from "./storage/gocryptfs.ts";

const MB = 1024 * 1024;
const STOP_TIMEOUT_S = 20;
const LABEL = {
  managed: "io.clack.managed",
  desktopId: "io.clack.desktop-id",
  ownerId: "io.clack.owner-id",
  scope: "io.clack.scope-fingerprint",
  resources: "io.clack.resources",
  encryption: "io.clack.encryption-mode",
};

export const containerName = (desktopId: string) => `clack-desktop-${desktopId}`;
export const networkName = (desktopId: string) => `clack-net-${desktopId}`;

export interface ContainerSpec {
  desktopId: string;
  ownerId: string;
  scopeFingerprint: string;
  controlToken: string;
  vncPassword: string;
  resources: DesktopResources;
  mount: ReturnType<StorageBackend["mount"]>;
  encryptionMode: EncryptionMode;
}

/** The complete, hardened container definition for one desktop. */
export function buildContainerOptions(
  config: Pick<RuntimeConfig, "image" | "controlAccess" | "chromiumSandbox">,
  spec: ContainerSpec,
): ContainerCreateOptions {
  const { resources } = spec;
  const ports = [`${CONTROL_PORT}/tcp`, `${VNC_WS_PORT}/tcp`];
  const allowUserns = config.chromiumSandbox === "userns";
  return {
    name: containerName(spec.desktopId),
    Hostname: "clack-desktop",
    Image: config.image,
    User: "1000:1000",
    Env: [
      `CLACK_CONTROL_TOKEN=${spec.controlToken}`,
      `CLACK_VNC_PASSWORD=${spec.vncPassword}`,
      `CLACK_CHROMIUM_SANDBOX=${config.chromiumSandbox}`,
    ],
    Labels: {
      [LABEL.managed]: "true",
      [LABEL.desktopId]: spec.desktopId,
      [LABEL.ownerId]: spec.ownerId,
      [LABEL.scope]: spec.scopeFingerprint,
      [LABEL.resources]: JSON.stringify(resources),
      [LABEL.encryption]: spec.encryptionMode,
    },
    ExposedPorts: Object.fromEntries(ports.map((port) => [port, {}])),
    StopTimeout: STOP_TIMEOUT_S,
    HostConfig: {
      // cgroup limits. Equal MemorySwap means no swap.
      Memory: resources.ramMb * MB,
      MemorySwap: resources.ramMb * MB,
      NanoCpus: Math.round(resources.cpus * 1e9),
      PidsLimit: resources.pidsLimit,
      ShmSize: resources.shmMb * MB,
      // Privileges
      Privileged: false,
      CapDrop: ["ALL"],
      SecurityOpt: [
        "no-new-privileges:true",
        `seccomp=${JSON.stringify(seccompProfile({ allowUserns }))}`,
      ],
      ReadonlyRootfs: true,
      Tmpfs: {
        "/tmp": "rw,nosuid,nodev,size=256m,mode=1777",
        "/run/clack": "rw,nosuid,nodev,noexec,size=8m,mode=0700,uid=1000,gid=1000",
      },
      Mounts: [spec.mount],
      // Network
      NetworkMode: networkName(spec.desktopId),
      PortBindings:
        config.controlAccess === "loopback"
          ? Object.fromEntries(ports.map((port) => [port, [{ HostIp: "127.0.0.1", HostPort: "" }]]))
          : {},
      // Not `always`: after a host reboot the encrypted storage is locked, and
      // the driver has to unlock it before the desktop may start.
      RestartPolicy: { Name: "on-failure", MaximumRetryCount: 5 },
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
    },
  };
}

export interface DockerDriverOptions {
  config: RuntimeConfig;
  docker?: Docker;
  /** Pass a KeyManager backed by a KMS to avoid a master key in the environment. */
  keys?: KeyManager;
  storage?: StorageBackend;
  snapshots?: SnapshotManager;
}

export class DockerRuntimeDriver implements RuntimeDriver {
  readonly #config: RuntimeConfig;
  readonly #docker: Docker;
  readonly #keys: KeyManager;
  readonly #storage: StorageBackend;
  readonly #snapshots: SnapshotManager;
  readonly #mutex = new KeyedMutex();

  constructor(options: DockerDriverOptions) {
    const { config } = options;
    this.#config = config;
    this.#docker = options.docker ?? new Docker();
    this.#keys = options.keys ?? new KeyManager(config.masterKey);
    this.#storage =
      options.storage ??
      (config.encryptionMode === "gocryptfs"
        ? new GocryptfsStorage({ root: config.storageRoot, keys: this.#keys })
        : new DevLocalStorage(this.#docker));
    this.#snapshots =
      options.snapshots ?? new SnapshotManager({ root: config.storageRoot, keys: this.#keys });
  }

  createDesktop(options: CreateDesktopOptions): Promise<DesktopInfo> {
    const desktopId = options.desktopId ?? newDesktopId();
    const { scope, snapshotId } = options;
    return this.#exclusive(desktopId, async () => {
      if (await this.#find(desktopId)) {
        throw new RuntimeError("already_exists", `Desktop ${desktopId} already exists`);
      }
      const resources = { ...this.#config.resources, ...options.resources };
      await this.#storage.create(desktopId, scope);
      try {
        await this.#provision(desktopId, scope, resources);
        if (snapshotId) await this.#import(desktopId, snapshotId, scope);
        await this.#startAndWait(desktopId);
      } catch (error) {
        await this.#teardown(desktopId).catch(() => {});
        await this.#storage.destroy(desktopId).catch(() => {});
        throw error;
      }
      return this.getDesktop(desktopId);
    });
  }

  async getDesktop(desktopId: string): Promise<DesktopInfo> {
    return toInfo(await this.#inspect(desktopId));
  }

  async listDesktops(): Promise<DesktopInfo[]> {
    const containers = await this.#docker.listContainers({
      all: true,
      filters: { label: [`${LABEL.managed}=true`] },
    });
    const found = await Promise.all(
      containers.map((c) => this.#find(c.Labels[LABEL.desktopId] ?? "")),
    );
    return found.filter((c) => c !== undefined).map(toInfo);
  }

  startDesktop(desktopId: string, scope: AgentScope): Promise<DesktopInfo> {
    return this.#exclusive(desktopId, async () => {
      await this.#authorize(desktopId, scope);
      await this.#storage.unlock(desktopId, scope);
      await this.#startAndWait(desktopId);
      return this.getDesktop(desktopId);
    });
  }

  stopDesktop(desktopId: string): Promise<void> {
    return this.#exclusive(desktopId, async () => {
      await this.#inspect(desktopId);
      await this.#stop(desktopId);
      await this.#storage.lock(desktopId);
    });
  }

  restartDesktop(desktopId: string, scope: AgentScope): Promise<DesktopInfo> {
    return this.#exclusive(desktopId, async () => {
      await this.#authorize(desktopId, scope);
      await this.#stop(desktopId);
      await this.#storage.unlock(desktopId, scope);
      await this.#startAndWait(desktopId);
      return this.getDesktop(desktopId);
    });
  }

  destroyDesktop(desktopId: string): Promise<void> {
    return this.#exclusive(desktopId, () => this.#destroy(desktopId));
  }

  archiveDesktop(desktopId: string, scope: AgentScope): Promise<SnapshotInfo> {
    return this.#exclusive(desktopId, async () => {
      await this.#authorize(desktopId, scope);
      await this.#stop(desktopId);
      const snapshot = await this.#export(desktopId, scope);
      await this.#destroy(desktopId);
      return snapshot;
    });
  }

  createSnapshot(desktopId: string, scope: AgentScope): Promise<SnapshotInfo> {
    return this.#exclusive(desktopId, async () => {
      const wasRunning = (await this.#authorize(desktopId, scope)).State.Running;
      await this.#stop(desktopId);
      try {
        return await this.#export(desktopId, scope);
      } finally {
        if (wasRunning) await this.#startAndWait(desktopId);
        else await this.#storage.lock(desktopId);
      }
    });
  }

  restoreSnapshot(options: RestoreOptions): Promise<RestoreResult> {
    const { desktopId, snapshotId, scope } = options;
    return this.#exclusive(desktopId, async () => {
      const before = await this.#authorize(desktopId, scope);
      const { resources } = toInfo(before);
      // Prove the snapshot is intact before touching current data.
      await this.#snapshots.verifySnapshot(snapshotId, scope);
      await this.#stop(desktopId);

      let safetySnapshot: SnapshotInfo | undefined;
      try {
        if (options.safetySnapshot ?? true) safetySnapshot = await this.#export(desktopId, scope);
      } catch (error) {
        if (before.State.Running) await this.#startAndWait(desktopId);
        throw error;
      }

      try {
        await this.#destroy(desktopId);
        await this.#storage.create(desktopId, scope);
        await this.#provision(desktopId, scope, resources);
        await this.#import(desktopId, snapshotId, scope);
        if (before.State.Running) await this.#startAndWait(desktopId);
        else await this.#storage.lock(desktopId);
      } catch (cause) {
        const saved = safetySnapshot
          ? `Its previous data is in snapshot ${safetySnapshot.snapshotId}.`
          : "No safety snapshot was taken.";
        throw new RuntimeError(
          "restore_failed",
          `Restoring ${snapshotId} into ${desktopId} failed: ${(cause as Error).message}. ${saved}`,
          { cause },
        );
      }
      const desktop = await this.getDesktop(desktopId);
      return safetySnapshot ? { desktop, safetySnapshot } : { desktop };
    });
  }

  listSnapshots(desktopId: string): Promise<SnapshotInfo[]> {
    return this.#snapshots.listSnapshots(desktopId);
  }

  deleteSnapshot(snapshotId: string, scope: AgentScope): Promise<void> {
    return this.#snapshots.deleteSnapshot(snapshotId, scope);
  }

  async control(desktopId: string): Promise<DesktopControlClient> {
    const address = this.#address(await this.#inspect(desktopId), CONTROL_PORT);
    return new DesktopControlClient(`http://${address}`, await this.#keys.controlToken(desktopId));
  }

  async vncEndpoint(desktopId: string): Promise<VncEndpoint> {
    const address = this.#address(await this.#inspect(desktopId), VNC_WS_PORT);
    return { url: `ws://${address}`, password: await this.#keys.vncPassword(desktopId) };
  }

  // --- Internals. Callers hold the desktop's lock. ---------------------------

  async #exclusive<T>(desktopId: string, task: () => Promise<T>): Promise<T> {
    assertDesktopId(desktopId);
    return this.#mutex.run(desktopId, task);
  }

  #container(desktopId: string) {
    return this.#docker.getContainer(containerName(desktopId));
  }

  async #find(desktopId: string): Promise<ContainerInspectInfo | undefined> {
    assertDesktopId(desktopId);
    try {
      return await this.#container(desktopId).inspect();
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  async #inspect(desktopId: string): Promise<ContainerInspectInfo> {
    const found = await this.#find(desktopId);
    if (!found) throw new RuntimeError("not_found", `Desktop ${desktopId} not found`);
    return found;
  }

  /** Checks the caller's scope against the one the desktop was created with. */
  async #authorize(desktopId: string, scope: AgentScope): Promise<ContainerInspectInfo> {
    const info = await this.#inspect(desktopId);
    const expected = info.Config.Labels[LABEL.scope] ?? "";
    if (!safeEqual(expected, await this.#keys.scopeFingerprint(desktopId, scope))) {
      throw new RuntimeError("forbidden", "Agent scope does not match this desktop");
    }
    return info;
  }

  async #provision(desktopId: string, scope: AgentScope, resources: DesktopResources) {
    // One bridge per desktop, so desktops cannot reach each other.
    await this.#docker.createNetwork({
      Name: networkName(desktopId),
      Driver: "bridge",
      Labels: { [LABEL.managed]: "true", [LABEL.desktopId]: desktopId },
    });
    await this.#docker.createContainer(
      buildContainerOptions(this.#config, {
        desktopId,
        ownerId: scope.ownerId,
        scopeFingerprint: await this.#keys.scopeFingerprint(desktopId, scope),
        controlToken: await this.#keys.controlToken(desktopId),
        vncPassword: await this.#keys.vncPassword(desktopId),
        resources,
        mount: this.#storage.mount(desktopId),
        encryptionMode: this.#storage.mode,
      }),
    );
  }

  async #startAndWait(desktopId: string): Promise<void> {
    const container = this.#container(desktopId);
    await ignoreStatus(304, container.start());
    const deadline = Date.now() + this.#config.readyTimeoutMs;
    while (Date.now() < deadline) {
      const info = await this.#inspect(desktopId);
      if (info.State.Status === "exited" || info.State.Status === "dead") break;
      if (info.State.Running) {
        const client = await this.control(desktopId);
        const health = await client.health().catch(() => undefined);
        if (health?.ok && health.chromium) return;
      }
      await sleep(250);
    }
    const logs = await container.logs({ stdout: true, stderr: true, tail: 20 }).catch(() => "");
    // Strip the binary stream framing Docker puts around each log line.
    const tail = logs.toString().replace(/[^\x20-\x7e\n]/g, "").trim();
    throw new RuntimeError("not_ready", `Desktop ${desktopId} did not become ready. Logs:\n${tail}`);
  }

  async #stop(desktopId: string): Promise<void> {
    await ignoreStatus(304, this.#container(desktopId).stop({ t: STOP_TIMEOUT_S }));
  }

  /** Removes the container and network but keeps storage. */
  async #teardown(desktopId: string): Promise<void> {
    await ignoreStatus(404, this.#container(desktopId).remove({ force: true }));
    await ignoreStatus(404, this.#docker.getNetwork(networkName(desktopId)).remove());
  }

  async #destroy(desktopId: string): Promise<void> {
    await this.#teardown(desktopId);
    await this.#storage.destroy(desktopId);
  }

  /** Snapshots a stopped desktop. Leaves its storage unlocked. */
  async #export(desktopId: string, scope: AgentScope): Promise<SnapshotInfo> {
    await this.#storage.unlock(desktopId, scope);
    // `/.` archives the directory's contents rather than the directory.
    const tar = await this.#container(desktopId).getArchive({ path: `${DATA_PATH}/.` });
    return this.#snapshots.createSnapshot(desktopId, scope, tar as Readable);
  }

  async #import(desktopId: string, snapshotId: string, scope: AgentScope): Promise<void> {
    await this.#snapshots.restoreSnapshot(snapshotId, scope, async (tar: Readable) => {
      await this.#container(desktopId).putArchive(tar, { path: DATA_PATH });
    });
  }

  #address(info: ContainerInspectInfo, port: number): string {
    if (!info.State.Running) throw new RuntimeError("not_running", "Desktop is not running");
    if (this.#config.controlAccess === "loopback") {
      const published = info.NetworkSettings.Ports[`${port}/tcp`]?.[0]?.HostPort;
      if (published) return `${this.#config.controlHost}:${published}`;
    } else {
      const ip = Object.values(info.NetworkSettings.Networks)[0]?.IPAddress;
      if (ip) return `${ip}:${port}`;
    }
    throw new RuntimeError("not_ready", `Desktop has no address for port ${port}`);
  }
}

async function ignoreStatus(status: number, request: Promise<unknown>): Promise<void> {
  try {
    await request;
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode !== status) throw error;
  }
}

function toInfo(info: ContainerInspectInfo): DesktopInfo {
  const labels = info.Config.Labels;
  return {
    desktopId: labels[LABEL.desktopId] ?? "",
    ownerId: labels[LABEL.ownerId] ?? "",
    state: info.State.Running ? "running" : "stopped",
    encryptionMode: labels[LABEL.encryption] as EncryptionMode,
    resources: JSON.parse(labels[LABEL.resources] ?? "{}") as DesktopResources,
    createdAt: info.Created,
  };
}
