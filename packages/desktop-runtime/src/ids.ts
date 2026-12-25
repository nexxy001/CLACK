import { randomUUID } from "node:crypto";
import { RuntimeError } from "./errors.ts";

// Ids become container names and file paths, so the format is strict.
const DESKTOP_ID = /^[a-z0-9][a-z0-9-]{2,47}$/;
const SNAPSHOT_ID = /^snap-[0-9a-f]{32}$/;

export const newDesktopId = () => randomUUID();
export const newSnapshotId = () => `snap-${randomUUID().replaceAll("-", "")}`;

export function assertDesktopId(id: string): void {
  if (!DESKTOP_ID.test(id)) throw new RuntimeError("invalid_argument", "Invalid desktop id");
}
export function assertSnapshotId(id: string): void {
  if (!SNAPSHOT_ID.test(id)) throw new RuntimeError("invalid_argument", "Invalid snapshot id");
}
