import { resolve } from "node:path";
import { z } from "zod";
import { RuntimeError } from "./errors.ts";

const number = (fallback: number, min: number, max: number) =>
  z.coerce.number().min(min).max(max).default(fallback);
const integer = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const schema = z.object({
  NODE_ENV: z.string().optional(),
  CLACK_MASTER_KEY: z.string({ error: "is required" }),
  ENCRYPTION_MODE: z.enum(["gocryptfs", "dev-local"]).optional(),
  CLACK_STORAGE_ROOT: z.string().default("./.clack-data"),
  CLACK_DESKTOP_IMAGE: z.string().default("clack/desktop:dev"),
  DESKTOP_RAM_MB: integer(1536, 512, 65_536),
  DESKTOP_CPUS: number(1.5, 0.25, 64),
  DESKTOP_PIDS_LIMIT: integer(1024, 256, 32_768),
  DESKTOP_SHM_MB: integer(256, 64, 8192),
  DESKTOP_READY_TIMEOUT_MS: integer(60_000, 1000, 600_000),
  DESKTOP_CONTROL_ACCESS: z.enum(["auto", "network", "loopback"]).default("auto"),
  DESKTOP_CONTROL_HOST: z.string().default("127.0.0.1"),
  CHROMIUM_SANDBOX: z.enum(["userns", "none"]).default("userns"),
});

export type EncryptionMode = "gocryptfs" | "dev-local";

export interface DesktopResources {
  ramMb: number;
  cpus: number;
  pidsLimit: number;
  shmMb: number;
}

export interface RuntimeConfig {
  masterKey: Buffer;
  encryptionMode: EncryptionMode;
  storageRoot: string;
  image: string;
  resources: DesktopResources;
  readyTimeoutMs: number;
  /** `network` dials the container's bridge IP; `loopback` uses ports published on 127.0.0.1. */
  controlAccess: "network" | "loopback";
  /** Where `loopback` ports are reached. Another name only from inside a container. */
  controlHost: string;
  chromiumSandbox: "userns" | "none";
}

export function parseMasterKey(value: string): Buffer {
  const text = value.trim();
  const key = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "base64");
  if (key.length !== 32) {
    throw new RuntimeError("invalid_config", "CLACK_MASTER_KEY must be 32 bytes, as base64 or hex");
  }
  return key;
}

export function loadRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): RuntimeConfig {
  // `FOO=` in a .env file means "not set".
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
  const parsed = schema.safeParse(present);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new RuntimeError("invalid_config", `Invalid configuration: ${issues.join("; ")}`);
  }
  const e = parsed.data;
  const production = e.NODE_ENV === "production";
  const encryptionMode = e.ENCRYPTION_MODE ?? (production ? "gocryptfs" : "dev-local");

  if (encryptionMode === "gocryptfs" && platform !== "linux") {
    throw new RuntimeError(
      "invalid_config",
      "ENCRYPTION_MODE=gocryptfs needs a Linux host. Use dev-local for local development.",
    );
  }
  if (encryptionMode === "dev-local" && production) {
    throw new RuntimeError(
      "invalid_config",
      "ENCRYPTION_MODE=dev-local leaves live desktop data unencrypted and is refused in production.",
    );
  }
  if (e.DESKTOP_SHM_MB >= e.DESKTOP_RAM_MB) {
    throw new RuntimeError("invalid_config", "DESKTOP_SHM_MB must be smaller than DESKTOP_RAM_MB");
  }

  return {
    masterKey: parseMasterKey(e.CLACK_MASTER_KEY),
    encryptionMode,
    storageRoot: resolve(e.CLACK_STORAGE_ROOT),
    image: e.CLACK_DESKTOP_IMAGE,
    resources: {
      ramMb: e.DESKTOP_RAM_MB,
      cpus: e.DESKTOP_CPUS,
      pidsLimit: e.DESKTOP_PIDS_LIMIT,
      shmMb: e.DESKTOP_SHM_MB,
    },
    readyTimeoutMs: e.DESKTOP_READY_TIMEOUT_MS,
    controlAccess:
      e.DESKTOP_CONTROL_ACCESS === "auto"
        ? platform === "linux"
          ? "network"
          : "loopback"
        : e.DESKTOP_CONTROL_ACCESS,
    controlHost: e.DESKTOP_CONTROL_HOST,
    chromiumSandbox: e.CHROMIUM_SANDBOX,
  };
}
