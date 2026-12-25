import type { DesktopControlClient } from "@clack/desktop-runtime";
import { z } from "zod";

export const SCREEN = { width: 1280, height: 800 };

const x = z.number().int().min(0).max(SCREEN.width - 1).describe("Pixels from the left edge");
const y = z.number().int().min(0).max(SCREEN.height - 1).describe("Pixels from the top edge");
const notches = z.number().int().min(-50).max(50).default(0);

/** Shared by the REST routes and the MCP tools. */
export const actionSchemas = {
  screenshot: z.strictObject({
    format: z.enum(["png", "webp"]).default("png"),
    output: z
      .enum(["base64", "file"])
      .default("base64")
      .describe("`file` saves the image under /data/screenshots in the desktop"),
  }),
  click: z.strictObject({ x, y, button: z.enum(["left", "middle", "right"]).default("left") }),
  type: z.strictObject({ text: z.string().min(1).max(10_000) }),
  key: z.strictObject({
    combo: z
      .string()
      .max(100)
      .regex(/^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*$/)
      .describe("Key or combination, such as `Return` or `ctrl+l`"),
  }),
  scroll: z.strictObject({
    x,
    y,
    dx: notches.describe("Wheel notches; positive scrolls right"),
    dy: notches.describe("Wheel notches; positive scrolls down"),
  }),
  shell: z.strictObject({
    command: z.string().min(1).max(100_000).describe("Bash command, run in /data/home"),
    timeoutMs: z.number().int().min(1).max(600_000).default(30_000),
  }),
};
export type ActionName = keyof typeof actionSchemas;
export type ActionInput<A extends ActionName> = z.output<(typeof actionSchemas)[A]>;

/** Actions that move the mouse or press keys, and so pause during a takeover. */
export const GUI_ACTIONS: ReadonlySet<ActionName> = new Set(["click", "type", "key", "scroll"]);

export const runners: {
  [A in ActionName]: (desktop: DesktopControlClient, input: ActionInput<A>) => Promise<object>;
} = {
  screenshot: (desktop, input) => desktop.screenshot(input),
  click: (desktop, input) => desktop.click(input),
  type: (desktop, input) => desktop.type(input.text),
  key: (desktop, input) => desktop.key(input.combo),
  scroll: (desktop, input) => desktop.scroll(input),
  shell: (desktop, input) => desktop.shell(input),
};
