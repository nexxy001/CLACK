import type Docker from "dockerode";
import type { MountSettings } from "dockerode";
import { RuntimeError } from "../errors.ts";
import { DATA_PATH, type StorageBackend } from "./backend.ts";

const volumeName = (desktopId: string) => `clack-data-${desktopId}`;

/**
 * Docker named volumes, for local development without FUSE. Live data is NOT
 * encrypted; only snapshot archives are.
 */
export class DevLocalStorage implements StorageBackend {
  readonly mode = "dev-local";
  readonly #docker: Docker;

  constructor(docker: Docker) {
    this.#docker = docker;
  }

  async exists(desktopId: string): Promise<boolean> {
    try {
      await this.#docker.getVolume(volumeName(desktopId)).inspect();
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  async create(desktopId: string): Promise<void> {
    if (await this.exists(desktopId)) {
      throw new RuntimeError("already_exists", `Storage for desktop ${desktopId} already exists`);
    }
    await this.#docker.createVolume({
      Name: volumeName(desktopId),
      Labels: { "io.clack.managed": "true", "io.clack.desktop-id": desktopId },
    });
  }

  async unlock(desktopId: string): Promise<void> {
    if (!(await this.exists(desktopId))) {
      throw new RuntimeError("not_found", `No storage for desktop ${desktopId}`);
    }
  }

  async lock(): Promise<void> {}

  async destroy(desktopId: string): Promise<void> {
    try {
      await this.#docker.getVolume(volumeName(desktopId)).remove();
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  mount(desktopId: string): MountSettings {
    return { Type: "volume", Source: volumeName(desktopId), Target: DATA_PATH };
  }
}

export function isNotFound(error: unknown): boolean {
  return (error as { statusCode?: number } | null)?.statusCode === 404;
}
