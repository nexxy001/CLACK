import { RuntimeError } from "@clack/desktop-runtime";
import type { PaymentRequired } from "@x402/core/types";

/** An error that is safe to show to the caller. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Carries the x402 quote the caller has to pay. */
export class PaymentRequiredError extends ApiError {
  readonly paymentRequired: PaymentRequired;
  constructor(paymentRequired: PaymentRequired) {
    super(402, "payment_required", paymentRequired.error ?? "Payment required");
    this.paymentRequired = paymentRequired;
  }
}

export const notFound = (what: string) => new ApiError(404, "not_found", `${what} not found`);

const RUNTIME_STATUS: Partial<Record<RuntimeError["code"], number>> = {
  invalid_argument: 400,
  not_found: 404,
  forbidden: 403,
  already_exists: 409,
  not_running: 503,
  not_ready: 503,
  control_failed: 502,
};

/** Maps any thrown value to an ApiError, hiding details of unexpected ones. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof RuntimeError) {
    const status = RUNTIME_STATUS[error.code];
    // Other codes can mention host paths, so they are only logged.
    if (status) return new ApiError(status, error.code, error.message.split("\n")[0] ?? error.code);
  }
  const status = (error as { statusCode?: number } | null)?.statusCode;
  if (status !== undefined && status >= 400 && status < 500) {
    return new ApiError(status, status === 429 ? "rate_limited" : "bad_request", (error as Error).message);
  }
  return new ApiError(500, "internal_error", "Something went wrong on our side");
}
