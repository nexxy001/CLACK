import { RuntimeError } from "./errors.ts";
import {
  DEFAULT_SHELL_TIMEOUT_MS,
  type ActionName,
  type ClickRequest,
  type ControlActions,
  type DragRequest,
  type ErrorBody,
  type HealthResult,
  type PointRequest,
  type ScreenshotRequest,
  type ScrollRequest,
  type ShellRequest,
} from "./protocol.ts";

const REQUEST_TIMEOUT_MS = 60_000;

/** Host-side client for one desktop's Agent Control Daemon. */
export class DesktopControlClient {
  readonly #baseUrl: string;
  readonly #token: string;

  constructor(baseUrl: string, token: string) {
    this.#baseUrl = baseUrl;
    this.#token = token;
  }

  screenshot = (request: ScreenshotRequest = {}) => this.#call("screenshot", request);
  click = (request: ClickRequest) => this.#call("click", request);
  doubleClick = (request: PointRequest) => this.#call("double_click", request);
  drag = (request: DragRequest) => this.#call("drag", request);
  scroll = (request: ScrollRequest) => this.#call("scroll", request);
  // Typing long text takes a while; the daemon enforces its own limit.
  type = (text: string) => this.#call("type", { text }, REQUEST_TIMEOUT_MS + text.length * 60);
  key = (combo: string) => this.#call("key", { combo });
  shell = (request: ShellRequest) =>
    this.#call("shell", request, (request.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS) + 10_000);

  async health(timeoutMs = 3000): Promise<HealthResult> {
    const response = await fetch(`${this.#baseUrl}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return (await response.json()) as HealthResult;
  }

  async #call<A extends ActionName>(
    action: A,
    body: ControlActions[A]["request"],
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<ControlActions[A]["result"]> {
    let response: Response;
    try {
      response = await fetch(`${this.#baseUrl}/v1/${action}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.#token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new RuntimeError("control_failed", `Desktop did not answer ${action}`, { cause });
    }
    if (!response.ok) {
      const failure = (await response.json().catch(() => null)) as ErrorBody | null;
      const detail = failure?.error.message ?? `HTTP ${response.status}`;
      const code = response.status === 400 ? "invalid_argument" : "control_failed";
      throw new RuntimeError(code, `${action} failed: ${detail}`);
    }
    return (await response.json()) as ControlActions[A]["result"];
  }
}
