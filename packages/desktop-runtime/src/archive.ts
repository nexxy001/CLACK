import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";
import { RuntimeError } from "./errors.ts";

/**
 * Chunked AES-256-GCM (the STREAM construction). Every chunk is authenticated
 * before it is released, and the final chunk is flagged in its nonce, so
 * tampering, reordering and truncation are all detected without buffering the
 * whole archive. The archive header is bound in as associated data.
 */
export const CHUNK_SIZE = 1024 * 1024;
const TAG_SIZE = 16;
export const NONCE_PREFIX_SIZE = 7;

export const newNoncePrefix = () => randomBytes(NONCE_PREFIX_SIZE);

function nonce(prefix: Buffer, counter: number, last: boolean): Buffer {
  const value = Buffer.alloc(12);
  prefix.copy(value, 0, 0, NONCE_PREFIX_SIZE);
  value.writeUInt32BE(counter, NONCE_PREFIX_SIZE); // Throws past 2^32 chunks.
  value.writeUInt8(last ? 1 : 0, 11);
  return value;
}

/** Emits fixed-size chunks, holding the last one back until the input ends. */
abstract class ChunkTransform extends Transform {
  readonly #size: number;
  #pending: Buffer[] = [];
  #length = 0;
  #counter = 0;

  constructor(size: number) {
    super();
    this.#size = size;
  }

  protected abstract chunk(data: Buffer, counter: number, last: boolean): Buffer;

  override _transform(data: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    try {
      this.#pending.push(data);
      this.#length += data.length;
      if (this.#length > this.#size) {
        const all = Buffer.concat(this.#pending);
        let offset = 0;
        while (all.length - offset > this.#size) {
          this.push(this.chunk(all.subarray(offset, offset + this.#size), this.#counter++, false));
          offset += this.#size;
        }
        this.#pending = [all.subarray(offset)];
        this.#length = all.length - offset;
      }
      done();
    } catch (error) {
      done(error as Error);
    }
  }

  override _flush(done: TransformCallback): void {
    try {
      this.push(this.chunk(Buffer.concat(this.#pending), this.#counter, true));
      done();
    } catch (error) {
      done(error as Error);
    }
  }
}

export interface ArchiveCipherOptions {
  key: Buffer;
  noncePrefix: Buffer;
  /** Raw header bytes to authenticate with every chunk. */
  header: Buffer;
}

export class EncryptStream extends ChunkTransform {
  readonly #options: ArchiveCipherOptions;
  readonly #aad: Buffer;

  constructor(options: ArchiveCipherOptions) {
    super(CHUNK_SIZE);
    this.#options = options;
    this.#aad = createHash("sha256").update(options.header).digest();
  }

  protected chunk(data: Buffer, counter: number, last: boolean): Buffer {
    const iv = nonce(this.#options.noncePrefix, counter, last);
    const cipher = createCipheriv("aes-256-gcm", this.#options.key, iv);
    cipher.setAAD(this.#aad);
    return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  }
}

export class DecryptStream extends ChunkTransform {
  readonly #options: ArchiveCipherOptions;
  readonly #aad: Buffer;

  constructor(options: ArchiveCipherOptions) {
    super(CHUNK_SIZE + TAG_SIZE);
    this.#options = options;
    this.#aad = createHash("sha256").update(options.header).digest();
  }

  protected chunk(data: Buffer, counter: number, last: boolean): Buffer {
    try {
      const iv = nonce(this.#options.noncePrefix, counter, last);
      const decipher = createDecipheriv("aes-256-gcm", this.#options.key, iv, {
        authTagLength: TAG_SIZE,
      });
      decipher.setAAD(this.#aad);
      decipher.setAuthTag(data.subarray(data.length - TAG_SIZE));
      return Buffer.concat([
        decipher.update(data.subarray(0, data.length - TAG_SIZE)),
        decipher.final(),
      ]);
    } catch (cause) {
      throw new RuntimeError("snapshot_corrupt", "Snapshot archive is corrupt or was tampered with", {
        cause,
      });
    }
  }
}
