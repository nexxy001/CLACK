import { spawn } from "node:child_process";
import type { ShellResult } from "../protocol.ts";

const MAX_OUTPUT_BYTES = 1024 * 1024;
/** How long to wait for trailing output once the process itself has exited. */
const DRAIN_MS = 250;

export interface RunOptions {
  timeoutMs: number;
  input?: string;
  cwd?: string;
}

/**
 * Runs a program in its own process group, capping output and killing the whole
 * group on timeout. A command that leaves a background child holding its pipes
 * open still returns as soon as the command itself exits.
 */
export function run(file: string, args: string[], options: RunOptions): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: options.cwd, detached: true, stdio: "pipe" });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    let truncated = false;
    let settled = false;

    const collect = (sink: Buffer[]) => {
      let size = 0;
      return (chunk: Buffer) => {
        const room = MAX_OUTPUT_BYTES - size;
        if (chunk.length > room) truncated = true;
        if (room <= 0) return;
        const kept = chunk.subarray(0, room);
        size += kept.length;
        sink.push(kept);
      };
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    // The child may exit without reading its input.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }, options.timeoutMs);

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        truncated,
      });
    };
    child.on("error", (error) => {
      clearTimeout(timer);
      settled = true;
      reject(error);
    });
    child.on("close", (code) => finish(code));
    child.on("exit", (code) => {
      clearTimeout(timer);
      setTimeout(() => finish(code), DRAIN_MS);
    });
  });
}
