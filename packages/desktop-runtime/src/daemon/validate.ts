import {
  DEFAULT_SHELL_TIMEOUT_MS,
  MAX_SHELL_TIMEOUT_MS,
  type ActionName,
  type ControlActions,
} from "../protocol.ts";

export class BadRequestError extends Error {}

export interface Screen {
  width: number;
  height: number;
}
type Body = Record<string, unknown>;
type Validated = { [A in ActionName]: Required<ControlActions[A]["request"]> };

const MAX_TEXT = 10_000;
const MAX_COMMAND = 100_000;
const MAX_SCROLL = 50;

function int(body: Body, key: string, min: number, max: number, fallback?: number): number {
  const value = body[key] ?? fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new BadRequestError(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function text(body: Body, key: string, max: number): string {
  const value = body[key];
  if (typeof value !== "string" || value.length === 0 || value.length > max || value.includes("\0")) {
    throw new BadRequestError(`${key} must be a string of 1 to ${max} characters without NUL`);
  }
  return value;
}

function oneOf<T extends string>(body: Body, key: string, options: readonly T[], fallback: T): T {
  const value = body[key] ?? fallback;
  if (!options.includes(value as T)) {
    throw new BadRequestError(`${key} must be one of: ${options.join(", ")}`);
  }
  return value as T;
}

const BUTTONS = ["left", "middle", "right"] as const;

/** Validates a request body, applying defaults. Throws BadRequestError. */
export const validators: {
  [A in ActionName]: (body: Body, screen: Screen) => Validated[A];
} = {
  screenshot: (b) => ({
    format: oneOf(b, "format", ["png", "webp"], "png"),
    output: oneOf(b, "output", ["base64", "file"], "base64"),
  }),
  click: (b, s) => ({ ...point(b, s), button: oneOf(b, "button", BUTTONS, "left") }),
  double_click: (b, s) => point(b, s),
  drag: (b, s) => ({
    fromX: int(b, "fromX", 0, s.width - 1),
    fromY: int(b, "fromY", 0, s.height - 1),
    toX: int(b, "toX", 0, s.width - 1),
    toY: int(b, "toY", 0, s.height - 1),
    button: oneOf(b, "button", BUTTONS, "left"),
  }),
  scroll: (b, s) => {
    const request = {
      ...point(b, s),
      dx: int(b, "dx", -MAX_SCROLL, MAX_SCROLL, 0),
      dy: int(b, "dy", -MAX_SCROLL, MAX_SCROLL, 0),
    };
    if (request.dx === 0 && request.dy === 0) throw new BadRequestError("dx or dy must be non-zero");
    return request;
  },
  type: (b) => ({ text: text(b, "text", MAX_TEXT) }),
  key: (b) => {
    const combo = text(b, "combo", 100);
    if (!/^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*$/.test(combo)) {
      throw new BadRequestError("combo must look like `Return` or `ctrl+shift+t`");
    }
    return { combo };
  },
  shell: (b) => ({
    command: text(b, "command", MAX_COMMAND),
    timeoutMs: int(b, "timeoutMs", 1, MAX_SHELL_TIMEOUT_MS, DEFAULT_SHELL_TIMEOUT_MS),
  }),
};

function point(body: Body, screen: Screen): { x: number; y: number } {
  return { x: int(body, "x", 0, screen.width - 1), y: int(body, "y", 0, screen.height - 1) };
}
