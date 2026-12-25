import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { onTestFinished } from "vitest";
import type { AgentScope } from "../src/keys.ts";

export const alice: AgentScope = { ownerId: "alice", secret: "alice-secret-0123456789" };
export const mallory: AgentScope = { ownerId: "alice", secret: "wrong-secret-0123456789" };

export async function tempDir(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "clack-test-"));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  return path;
}

/** Emits data in awkward sizes, so chunk boundaries never line up. */
export function streamOf(data: Buffer, step = 70_001): Readable {
  return Readable.from(
    (function* () {
      for (let i = 0; i < data.length; i += step) yield data.subarray(i, i + step);
    })(),
  );
}

export const collect = (stream: Readable) => buffer(stream);
export const random = randomBytes;
