import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { loadRuntimeConfig, parseMasterKey } from "../src/config.ts";

const key = randomBytes(32);
const base = { CLACK_MASTER_KEY: key.toString("base64") };

test("defaults suit a 16 GB laptop", () => {
  const config = loadRuntimeConfig(base, "win32");
  expect(config.resources).toEqual({ ramMb: 1536, cpus: 1.5, pidsLimit: 1024, shmMb: 256 });
  expect(config.encryptionMode).toBe("dev-local");
  expect(config.controlAccess).toBe("loopback");
  expect(config.controlHost).toBe("127.0.0.1");
  expect(config.chromiumSandbox).toBe("userns");
});

test("reads overrides and treats empty values as unset", () => {
  const config = loadRuntimeConfig(
    { ...base, DESKTOP_RAM_MB: "4096", DESKTOP_CPUS: "2", CLACK_DESKTOP_IMAGE: "", DESKTOP_CONTROL_HOST: "host.docker.internal" },
    "linux",
  );
  expect(config.resources).toMatchObject({ ramMb: 4096, cpus: 2 });
  expect(config.image).toBe("clack/desktop:dev");
  expect(config.controlAccess).toBe("network");
  expect(config.controlHost).toBe("host.docker.internal");
});

test("production requires gocryptfs", () => {
  const env = { ...base, NODE_ENV: "production" };
  expect(loadRuntimeConfig(env, "linux").encryptionMode).toBe("gocryptfs");
  expect(() => loadRuntimeConfig({ ...env, ENCRYPTION_MODE: "dev-local" }, "linux")).toThrow(
    /refused in production/,
  );
});

test("gocryptfs is refused off Linux", () => {
  expect(() => loadRuntimeConfig({ ...base, ENCRYPTION_MODE: "gocryptfs" }, "win32")).toThrow(
    /Linux host/,
  );
});

test.each([
  [{ DESKTOP_RAM_MB: "lots" }, /DESKTOP_RAM_MB/],
  [{ DESKTOP_RAM_MB: "64" }, /DESKTOP_RAM_MB/],
  [{ DESKTOP_CPUS: "0" }, /DESKTOP_CPUS/],
  [{ DESKTOP_SHM_MB: "2048" }, /smaller than/],
  [{ ENCRYPTION_MODE: "none" }, /ENCRYPTION_MODE/],
  [{ CLACK_MASTER_KEY: "" }, /CLACK_MASTER_KEY/],
  [{ CLACK_MASTER_KEY: "c2hvcnQ=" }, /32 bytes/],
])("rejects %j", (env, message) => {
  expect(() => loadRuntimeConfig({ ...base, ...env }, "win32")).toThrow(message);
});

test("master key may be hex or base64", () => {
  expect(parseMasterKey(key.toString("hex"))).toEqual(key);
  expect(parseMasterKey(key.toString("base64"))).toEqual(key);
});
