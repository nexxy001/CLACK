import { createCipheriv } from "node:crypto";

/** The parts of the RFB (VNC) protocol the live-view proxy needs. */
export const RFB_VERSION = Buffer.from("RFB 003.008\n");

/** Buffers a byte stream so that a handshake can read exact lengths. */
export class ByteReader {
  #buffer: Buffer = Buffer.alloc(0);
  #wake: (() => void) | undefined;
  #error: Error | undefined;

  push(chunk: Buffer) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    this.#wake?.();
  }

  fail(error: Error) {
    this.#error = error;
    this.#wake?.();
  }

  async read(length: number): Promise<Buffer> {
    while (this.#buffer.length < length) {
      if (this.#error) throw this.#error;
      await new Promise<void>((resolve) => (this.#wake = resolve));
    }
    const value = this.#buffer.subarray(0, length);
    this.#buffer = this.#buffer.subarray(length);
    return value;
  }

  /** Everything received beyond the handshake. */
  rest(): Buffer {
    const value = this.#buffer;
    this.#buffer = Buffer.alloc(0);
    return value;
  }
}

/** VNC authentication: DES with the bits of every key byte reversed. */
export function vncResponse(password: string, challenge: Buffer): Buffer {
  const key = Buffer.alloc(8);
  Buffer.from(password, "latin1").copy(key, 0, 0, 8);
  for (let i = 0; i < 8; i++) {
    let reversed = 0;
    for (let bit = 0; bit < 8; bit++) if ((key[i] ?? 0) & (1 << bit)) reversed |= 0x80 >> bit;
    key[i] = reversed;
  }
  // OpenSSL 3 no longer offers single DES; triple DES with equal keys is the same.
  const cipher = createCipheriv("des-ede3-ecb", Buffer.concat([key, key, key]), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

/** Logs in to the desktop's VNC server. */
export async function serverHandshake(reader: ByteReader, send: (data: Buffer) => void, password: string) {
  const version = await reader.read(12);
  if (!version.toString("latin1").startsWith("RFB 003.008")) throw new Error("Unexpected VNC version");
  send(RFB_VERSION);
  const types = await reader.read((await reader.read(1)).readUInt8(0));
  if (!types.includes(2)) throw new Error("VNC server does not offer password login");
  send(Buffer.from([2]));
  send(vncResponse(password, await reader.read(16)));
  if ((await reader.read(4)).readUInt32BE(0) !== 0) throw new Error("VNC login failed");
}

/** Greets the browser. It is already authenticated, so no password is asked. */
export async function clientHandshake(reader: ByteReader, send: (data: Buffer) => void) {
  send(RFB_VERSION);
  if (!(await reader.read(12)).equals(RFB_VERSION)) throw new Error("Unsupported viewer version");
  send(Buffer.from([1, 1])); // One security type on offer: None.
  if ((await reader.read(1)).readUInt8(0) !== 1) throw new Error("Unsupported security type");
  send(Buffer.alloc(4)); // Accepted.
  await reader.read(1); // Whether to share the desktop; it always is.
}

const KEY_EVENT = 4;
const POINTER_EVENT = 5;
const CLIPBOARD = 6;
const QEMU = 255;
const INPUT = new Set([KEY_EVENT, POINTER_EVENT, CLIPBOARD, QEMU]);
const MAX_CLIPBOARD = 1024 * 1024;

/** Length of the message at the start of `data`, or undefined if incomplete. */
function messageLength(data: Buffer): number | undefined {
  const needs = (bytes: number) => data.length >= bytes;
  switch (data[0]) {
    case 0: return 20; // SetPixelFormat
    case 2: return needs(4) ? 4 + 4 * data.readUInt16BE(2) : undefined; // SetEncodings
    case 3: return 10; // FramebufferUpdateRequest
    case KEY_EVENT: return 8;
    case POINTER_EVENT: return 6;
    case CLIPBOARD: {
      if (!needs(8)) return undefined;
      const length = Math.abs(data.readInt32BE(4)); // Negative: extended clipboard.
      if (length > MAX_CLIPBOARD) throw new Error("Clipboard too large");
      return 8 + length;
    }
    case 150: return 10; // EnableContinuousUpdates
    case 248: return needs(9) ? 9 + data.readUInt8(8) : undefined; // Fence
    case 250: return 4; // xvp (shutdown and reboot requests)
    case 251: return needs(8) ? 8 + 16 * data.readUInt8(6) : undefined; // SetDesktopSize
    case QEMU: return 12; // Extended key event
    default: throw new Error(`Unknown viewer message ${data[0]}`);
  }
}
/** Would change the desktop itself, so never forwarded. */
const FORBIDDEN = new Set([250, 251]);

/**
 * Filters what a viewer sends. Screen requests always pass; mouse, keyboard and
 * clipboard only pass while `inputAllowed` is true.
 */
export class ViewerFilter {
  inputAllowed: boolean;
  #buffer: Buffer = Buffer.alloc(0);
  readonly #keysDown = new Set<number>();
  #pointer: { x: number; y: number; buttons: number } = { x: 0, y: 0, buttons: 0 };

  constructor(inputAllowed: boolean) {
    this.inputAllowed = inputAllowed;
  }

  /** Returns the bytes to forward. Throws on a malformed stream. */
  push(chunk: Buffer): Buffer {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    const forward: Buffer[] = [];
    while (this.#buffer.length > 0) {
      const length = messageLength(this.#buffer);
      if (length === undefined || this.#buffer.length < length) break;
      const message = this.#buffer.subarray(0, length);
      this.#buffer = this.#buffer.subarray(length);
      const type = message[0] as number;
      if (FORBIDDEN.has(type) || (INPUT.has(type) && !this.inputAllowed)) continue;
      this.#track(type, message);
      forward.push(message);
    }
    return Buffer.concat(forward);
  }

  #track(type: number, message: Buffer) {
    if (type === KEY_EVENT || type === QEMU) {
      const key = message.readUInt32BE(4);
      const down = type === KEY_EVENT ? message[1] !== 0 : message.readUInt16BE(2) !== 0;
      if (down) this.#keysDown.add(key);
      else this.#keysDown.delete(key);
    } else if (type === POINTER_EVENT) {
      this.#pointer = {
        buttons: message.readUInt8(1),
        x: message.readUInt16BE(2),
        y: message.readUInt16BE(4),
      };
    }
  }

  /** Releases whatever the human was still holding, so nothing stays pressed. */
  release(): Buffer {
    const messages = [...this.#keysDown].map((key) => {
      const message = Buffer.alloc(8);
      message.writeUInt8(KEY_EVENT, 0);
      message.writeUInt32BE(key, 4);
      return message;
    });
    if (this.#pointer.buttons !== 0) {
      const message = Buffer.alloc(6);
      message.writeUInt8(POINTER_EVENT, 0);
      message.writeUInt16BE(this.#pointer.x, 2);
      message.writeUInt16BE(this.#pointer.y, 4);
      messages.push(message);
    }
    this.#keysDown.clear();
    this.#pointer.buttons = 0;
    return Buffer.concat(messages);
  }
}
