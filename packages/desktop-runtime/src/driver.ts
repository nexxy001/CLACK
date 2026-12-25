import type { DesktopResources, EncryptionMode } from "./config.ts";
import type { DesktopControlClient } from "./control-client.ts";
import type { AgentScope } from "./keys.ts";
import type { SnapshotInfo } from "./snapshots.ts";

export interface CreateDesktopOptions {
  scope: AgentScope;
  /** Generated when omitted. */
  desktopId?: string;
  /** Start from this snapshot instead of an empty /data. */
  snapshotId?: string;
  resources?: Partial<DesktopResources>;
}

export interface RestoreOptions {
  desktopId: string;
  snapshotId: string;
  scope: AgentScope;
  /** Snapshot the current /data before replacing it. Default true. */
  safetySnapshot?: boolean;
}

export interface RestoreResult {
  desktop: DesktopInfo;
  safetySnapshot?: SnapshotInfo;
}

export interface DesktopInfo {
  desktopId: string;
  ownerId: string;
  state: "running" | "stopped";
  encryptionMode: EncryptionMode;
  resources: DesktopResources;
  createdAt: string;
}

export interface VncEndpoint {
  /** WebSocket URL of the desktop's websockify. */
  url: string;
  password: string;
}

/**
 * Everything the CLACK control plane needs from a desktop host. Docker is the
 * first implementation; Firecracker, Fly or Kubernetes can follow.
 */
export interface RuntimeDriver {
  createDesktop(options: CreateDesktopOptions): Promise<DesktopInfo>;
  getDesktop(desktopId: string): Promise<DesktopInfo>;
  listDesktops(): Promise<DesktopInfo[]>;
  /** Resumes a stopped desktop. Needs the scope to unlock its storage. */
  startDesktop(desktopId: string, scope: AgentScope): Promise<DesktopInfo>;
  /** Suspends: shuts down cleanly, frees RAM and locks storage. Data is kept. */
  stopDesktop(desktopId: string): Promise<void>;
  restartDesktop(desktopId: string, scope: AgentScope): Promise<DesktopInfo>;
  /** Permanently deletes the desktop and its /data. Snapshots are kept. */
  destroyDesktop(desktopId: string): Promise<void>;
  /** Takes a final snapshot, then destroys the desktop. */
  archiveDesktop(desktopId: string, scope: AgentScope): Promise<SnapshotInfo>;

  /** Briefly stops a running desktop so that the snapshot is consistent. */
  createSnapshot(desktopId: string, scope: AgentScope): Promise<SnapshotInfo>;
  /** Replaces /data in an existing desktop. */
  restoreSnapshot(options: RestoreOptions): Promise<RestoreResult>;
  listSnapshots(desktopId: string): Promise<SnapshotInfo[]>;
  deleteSnapshot(snapshotId: string, scope: AgentScope): Promise<void>;

  /** Client for the desktop's control daemon. Endpoints change on restart. */
  control(desktopId: string): Promise<DesktopControlClient>;
  vncEndpoint(desktopId: string): Promise<VncEndpoint>;
}
