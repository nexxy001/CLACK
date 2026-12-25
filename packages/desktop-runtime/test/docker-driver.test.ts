import type Docker from "dockerode";
import { expect, test } from "vitest";
import { loadRuntimeConfig } from "../src/config.ts";
import { buildContainerOptions, DockerRuntimeDriver } from "../src/docker-driver.ts";
import { seccompProfile } from "../src/seccomp.ts";
import { alice, mallory, random, tempDir } from "./helpers.ts";

const env = { CLACK_MASTER_KEY: random(32).toString("hex") };

const spec = {
  desktopId: "desk-1",
  ownerId: "alice",
  scopeFingerprint: "f",
  controlToken: "t",
  vncPassword: "p",
  resources: { ramMb: 1536, cpus: 1.5, pidsLimit: 1024, shmMb: 256 },
  mount: { Type: "volume", Source: "clack-data-desk-1", Target: "/data" },
  encryptionMode: "dev-local",
} as const;

test("containers are limited and hardened", () => {
  const options = buildContainerOptions(loadRuntimeConfig(env, "linux"), spec);
  expect(options.User).toBe("1000:1000");
  expect(options.HostConfig).toMatchObject({
    Memory: 1536 * 1024 * 1024,
    MemorySwap: 1536 * 1024 * 1024,
    NanoCpus: 1_500_000_000,
    PidsLimit: 1024,
    Privileged: false,
    CapDrop: ["ALL"],
    ReadonlyRootfs: true,
    NetworkMode: "clack-net-desk-1",
    PortBindings: {},
  });
  expect(options.HostConfig?.CapAdd).toBeUndefined();
  expect(options.HostConfig?.Binds).toBeUndefined();
  expect(options.HostConfig?.SecurityOpt).toContain("no-new-privileges:true");
});

test("loopback access never publishes beyond 127.0.0.1", () => {
  const options = buildContainerOptions(loadRuntimeConfig(env, "win32"), spec);
  const bindings = Object.values(
    options.HostConfig?.PortBindings as Record<string, { HostIp: string }[]>,
  ).flat();
  expect(bindings).toHaveLength(2);
  expect(bindings.every((b) => b.HostIp === "127.0.0.1")).toBe(true);
});

test("seccomp only opens user namespaces for Chromium's sandbox", () => {
  const names = (allowUserns: boolean) =>
    seccompProfile({ allowUserns }).syscalls.flatMap((rule) => rule.names);
  expect(names(true)).toEqual(expect.arrayContaining(["unshare", "chroot"]));
  expect(names(false)).not.toContain("unshare");
  for (const blocked of ["mount", "bpf", "setns", "clone3", "keyctl", "io_uring_setup"]) {
    expect(names(true)).not.toContain(blocked);
  }
});

/** Enough of dockerode for lifecycle rules; the smoke script covers the rest. */
function fakeDocker(failStart = false) {
  const log: string[] = [];
  const missing = () => Object.assign(new Error("no such object"), { statusCode: 404 });
  const volumes = new Set<string>();
  let container: { Config: { Labels: Record<string, string> }; State: object } | undefined;
  const docker = {
    getVolume: (name: string) => ({
      inspect: async () => {
        if (!volumes.has(name)) throw missing();
      },
      remove: async () => {
        log.push("volume.remove");
        if (!volumes.delete(name)) throw missing();
      },
    }),
    createVolume: async ({ Name }: { Name: string }) => void volumes.add(Name),
    createNetwork: async () => void log.push("network.create"),
    getNetwork: () => ({ remove: async () => void log.push("network.remove") }),
    createContainer: async (options: { Labels: Record<string, string> }) => {
      container = {
        Config: { Labels: options.Labels },
        State: { Running: false, Status: "exited" },
      };
    },
    getContainer: () => ({
      inspect: async () => {
        if (!container) throw missing();
        return container;
      },
      start: async () => {
        if (failStart) throw new Error("cannot start");
      },
      stop: async () => {
        log.push("container.stop");
        throw Object.assign(new Error("not modified"), { statusCode: 304 });
      },
      logs: async () => Buffer.from("boom"),
      remove: async () => {
        log.push("container.remove");
        container = undefined;
      },
    }),
  };
  return { docker: docker as unknown as Docker, log, volumes };
}

async function driverWith(docker: Docker) {
  const root = await tempDir();
  const config = loadRuntimeConfig({ ...env, CLACK_STORAGE_ROOT: root }, "linux");
  return new DockerRuntimeDriver({ config, docker });
}

test("a failed create cleans up its container, network and volume", async () => {
  const { docker, log, volumes } = fakeDocker(true);
  const driver = await driverWith(docker);
  await expect(driver.createDesktop({ desktopId: "desk-1", scope: alice })).rejects.toThrow(
    /cannot start/,
  );
  expect(log).toEqual(["network.create", "container.remove", "network.remove", "volume.remove"]);
  expect(volumes.size).toBe(0);
});

test("a desktop that exits during start-up reports its logs", async () => {
  const driver = await driverWith(fakeDocker().docker);
  await expect(driver.createDesktop({ desktopId: "desk-1", scope: alice })).rejects.toThrow(
    /did not become ready[^]*boom/,
  );
});

test("scoped operations refuse a wrong agent secret before touching anything", async () => {
  const { docker, log } = fakeDocker();
  const driver = await driverWith(docker);
  await docker.createContainer({ Labels: { "io.clack.scope-fingerprint": "someone-else" } });
  const id = "desk-1";
  for (const attempt of [
    () => driver.startDesktop(id, mallory),
    () => driver.createSnapshot(id, mallory),
    () => driver.archiveDesktop(id, mallory),
    () => driver.restoreSnapshot({ desktopId: id, snapshotId: "snap-x", scope: mallory }),
  ]) {
    await expect(attempt()).rejects.toThrow(/does not match/);
  }
  expect(log).toEqual([]);
});

test("rejects ids that are unsafe as container names", async () => {
  const driver = await driverWith(fakeDocker().docker);
  await expect(driver.createDesktop({ desktopId: "../x", scope: alice })).rejects.toThrow(
    /Invalid desktop id/,
  );
});
