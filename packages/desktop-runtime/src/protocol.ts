/**
 * Wire types shared by the in-container Agent Control Daemon and its host-side
 * client. Must stay dependency-free: the daemon runs this file directly in Node.
 */
export const CONTROL_PORT = 7070;
export const VNC_WS_PORT = 6080;

export type MouseButton = "left" | "middle" | "right";
export type ImageFormat = "png" | "webp";

export interface ScreenshotRequest {
  format?: ImageFormat;
  /** `base64` returns the image inline; `file` saves it under /data/screenshots. */
  output?: "base64" | "file";
}
export interface ScreenshotResult {
  format: ImageFormat;
  mimeType: string;
  width: number;
  height: number;
  /** Present when output is `base64`. */
  data?: string;
  /** Path inside the desktop, present when output is `file`. */
  path?: string;
}
export interface PointRequest {
  x: number;
  y: number;
}
export interface ClickRequest extends PointRequest {
  button?: MouseButton;
}
export interface DragRequest {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  button?: MouseButton;
}
export interface ScrollRequest extends PointRequest {
  /** Wheel notches. Positive scrolls right. */
  dx?: number;
  /** Wheel notches. Positive scrolls down. */
  dy?: number;
}
export interface TypeRequest {
  text: string;
}
export interface KeyRequest {
  /** xdotool key combo, e.g. `ctrl+l` or `Return`. */
  combo: string;
}
export interface ShellRequest {
  command: string;
  timeoutMs?: number;
}
export interface ShellResult {
  /** Null when the command was killed by a signal. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when stdout or stderr exceeded the output cap and was cut. */
  truncated: boolean;
}
export interface HealthResult {
  ok: boolean;
  display: boolean;
  /** /data is mounted and readable. */
  storage: boolean;
  /** The browser window is open and accepts input. */
  chromium: boolean;
}
export type OkResult = { ok: true };

export interface ControlActions {
  screenshot: { request: ScreenshotRequest; result: ScreenshotResult };
  click: { request: ClickRequest; result: OkResult };
  double_click: { request: PointRequest; result: OkResult };
  drag: { request: DragRequest; result: OkResult };
  scroll: { request: ScrollRequest; result: OkResult };
  type: { request: TypeRequest; result: OkResult };
  key: { request: KeyRequest; result: OkResult };
  shell: { request: ShellRequest; result: ShellResult };
}
export type ActionName = keyof ControlActions;

export interface ErrorBody {
  error: { code: string; message: string };
}

export const MAX_SHELL_TIMEOUT_MS = 600_000;
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
