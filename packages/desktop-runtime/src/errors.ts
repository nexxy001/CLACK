export type RuntimeErrorCode =
  | "invalid_config"
  | "invalid_argument"
  | "not_found"
  | "already_exists"
  | "forbidden"
  | "not_running"
  | "not_ready"
  | "storage_failed"
  | "snapshot_corrupt"
  | "restore_failed"
  | "control_failed";

export class RuntimeError extends Error {
  readonly code: RuntimeErrorCode;
  constructor(code: RuntimeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RuntimeError";
    this.code = code;
  }
}
