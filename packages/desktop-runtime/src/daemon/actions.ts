import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import type { ActionName, ControlActions, MouseButton, OkResult } from "../protocol.ts";
import { run } from "./exec.ts";
import type { Screen } from "./validate.ts";

export type ActionHandlers = {
  [A in ActionName]: (
    request: Required<ControlActions[A]["request"]>,
  ) => Promise<ControlActions[A]["result"]>;
};

const TOOL_TIMEOUT_MS = 15_000;
const TYPE_DELAY_MS = 12;
const BUTTON: Record<MouseButton, string> = { left: "1", middle: "2", right: "3" };
const SCROLL = { up: "4", down: "5", left: "6", right: "7" };
const OK: OkResult = { ok: true };

async function tool(file: string, args: string[], input?: string, timeoutMs = TOOL_TIMEOUT_MS) {
  const result = await run(file, args, input === undefined ? { timeoutMs } : { timeoutMs, input });
  if (result.exitCode !== 0) {
    const reason = result.timedOut ? "timed out" : result.stderr.trim().slice(0, 500);
    throw new Error(`${file} failed: ${reason}`);
  }
}
const xdotool = (...args: (string | number)[]) => tool("xdotool", args.map(String));

/** Runs tasks one at a time so concurrent calls cannot interleave GUI input. */
function serialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const next = tail.then(task);
    tail = next.catch(() => {});
    return next;
  };
}

export function createActions(screen: Screen): ActionHandlers {
  const gui = serialQueue();
  return {
    screenshot: ({ format, output }) =>
      gui(async () => {
        const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
        const directory = output === "file" ? "/data/screenshots" : "/tmp";
        const png = `/tmp/clack-${name}.png`;
        const target = `${directory}/clack-${name}.${format}`;
        try {
          await tool("scrot", ["--pointer", "--overwrite", png]);
          if (format === "webp") await tool("cwebp", ["-quiet", "-q", "80", png, "-o", target]);
          else if (target !== png) await tool("cp", [png, target]);
          const base = { format, mimeType: `image/${format}`, ...screen };
          if (output === "file") return { ...base, path: target };
          return { ...base, data: (await readFile(target)).toString("base64") };
        } finally {
          await rm(png, { force: true });
          if (output === "base64") await rm(target, { force: true });
        }
      }),
    click: ({ x, y, button }) =>
      gui(async () => {
        await xdotool("mousemove", x, y, "click", BUTTON[button]);
        return OK;
      }),
    double_click: ({ x, y }) =>
      gui(async () => {
        await xdotool("mousemove", x, y, "click", "--repeat", 2, "--delay", 80, 1);
        return OK;
      }),
    drag: ({ fromX, fromY, toX, toY, button }) =>
      gui(async () => {
        const b = BUTTON[button];
        // Intermediate points: many apps ignore a drag that teleports.
        const steps = Array.from({ length: 10 }, (_, i) => {
          const t = (i + 1) / 10;
          const x = Math.round(fromX + (toX - fromX) * t);
          const y = Math.round(fromY + (toY - fromY) * t);
          return ["mousemove", x, y, "sleep", 0.02];
        }).flat();
        try {
          await xdotool("mousemove", fromX, fromY, "mousedown", b, "sleep", 0.05, ...steps);
        } finally {
          await xdotool("mouseup", b);
        }
        return OK;
      }),
    scroll: ({ x, y, dx, dy }) =>
      gui(async () => {
        await xdotool("mousemove", x, y);
        const wheel = (notches: number, button: string) =>
          xdotool("click", "--repeat", Math.abs(notches), "--delay", 15, button);
        if (dy !== 0) await wheel(dy, dy > 0 ? SCROLL.down : SCROLL.up);
        if (dx !== 0) await wheel(dx, dx > 0 ? SCROLL.right : SCROLL.left);
        return OK;
      }),
    type: ({ text }) =>
      gui(async () => {
        const args = ["type", "--clearmodifiers", "--delay", String(TYPE_DELAY_MS), "--file", "-"];
        // Allow several times the nominal typing time on a busy desktop.
        await tool("xdotool", args, text, TOOL_TIMEOUT_MS + text.length * TYPE_DELAY_MS * 5);
        return OK;
      }),
    key: ({ combo }) =>
      gui(async () => {
        await xdotool("key", "--clearmodifiers", combo);
        return OK;
      }),
    shell: ({ command, timeoutMs }) =>
      run("/bin/bash", ["-c", command], { timeoutMs, cwd: "/data/home" }),
  };
}
