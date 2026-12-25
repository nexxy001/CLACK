import type { MountSettings } from "dockerode";
import type { EncryptionMode } from "../config.ts";
import type { AgentScope } from "../keys.ts";

/** Owns the persistent storage that is mounted at /data in one desktop. */
export interface StorageBackend {
  readonly mode: EncryptionMode;
  exists(desktopId: string): Promise<boolean>;
  /** Creates empty storage and unlocks it. Fails if it already exists. */
  create(desktopId: string, scope: AgentScope): Promise<void>;
  /** Unlocks existing storage. Does nothing if it is already unlocked. */
  unlock(desktopId: string, scope: AgentScope): Promise<void>;
  /** Removes plaintext access. The desktop must be stopped. */
  lock(desktopId: string): Promise<void>;
  /** Permanently deletes the storage. */
  destroy(desktopId: string): Promise<void>;
  /** Docker mount for /data. */
  mount(desktopId: string): MountSettings;
}

export const DATA_PATH = "/data";
