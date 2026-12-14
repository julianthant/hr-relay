import { type FileHandle } from "node:fs/promises";
import { IO_CHUNK_BYTES } from "./verified-artifact-io.js";

export class ByteCursor {
  readonly #handle: FileHandle;
  readonly #end: number | undefined;
  readonly #signal: AbortSignal | undefined;
  #buffer = Buffer.alloc(0);
  #bufferIndex = 0;
  #nextReadPosition: number;
  #offset: number;

  constructor(handle: FileHandle, start = 0, end?: number, signal?: AbortSignal) {
    this.#handle = handle;
    this.#nextReadPosition = start;
    this.#offset = start;
    this.#end = end;
    this.#signal = signal;
  }

  get offset(): number {
    return this.#offset;
  }

  async #fill(): Promise<boolean> {
    this.#signal?.throwIfAborted();
    if (this.#bufferIndex < this.#buffer.byteLength) return true;
    if (this.#end !== undefined && this.#nextReadPosition >= this.#end) return false;
    const remaining = this.#end === undefined
      ? IO_CHUNK_BYTES
      : Math.min(IO_CHUNK_BYTES, this.#end - this.#nextReadPosition);
    const next = Buffer.allocUnsafe(remaining);
    const { bytesRead } = await this.#handle.read(next, 0, next.byteLength, this.#nextReadPosition);
    if (bytesRead === 0) return false;
    this.#buffer = next.subarray(0, bytesRead);
    this.#bufferIndex = 0;
    this.#nextReadPosition += bytesRead;
    return true;
  }

  async peek(): Promise<number | undefined> {
    if (!await this.#fill()) return undefined;
    return this.#buffer[this.#bufferIndex];
  }

  async read(): Promise<number | undefined> {
    if (!await this.#fill()) return undefined;
    const value = this.#buffer[this.#bufferIndex];
    this.#bufferIndex += 1;
    this.#offset += 1;
    return value;
  }

  async readChunk(): Promise<Uint8Array | undefined> {
    if (!await this.#fill()) return undefined;
    const chunk = this.#buffer.subarray(this.#bufferIndex);
    this.#bufferIndex = this.#buffer.byteLength;
    this.#offset += chunk.byteLength;
    return chunk;
  }
}

function byteLabel(byte: number | undefined): string {
  return byte === undefined ? "end of input" : `byte 0x${byte.toString(16).padStart(2, "0")}`;
}

export async function expectByte(cursor: ByteCursor, expected: number, label: string): Promise<void> {
  const actual = await cursor.read();
  if (actual !== expected) throw new Error(`stored artifact JSON expected ${label}, received ${byteLabel(actual)}`);
}

function isWhitespace(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

export async function skipWhitespace(cursor: ByteCursor): Promise<void> {
  while (isWhitespace(await cursor.peek())) await cursor.read();
}

export function hexValue(byte: number): number | undefined {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  return undefined;
}

async function readEscape(cursor: ByteCursor): Promise<number> {
  const escaped = await cursor.read();
  if (escaped === undefined) throw new Error("stored artifact JSON has an incomplete escape");
  switch (escaped) {
    case 0x22: case 0x5c: case 0x2f: return escaped;
    case 0x62: return 0x08;
    case 0x66: return 0x0c;
    case 0x6e: return 0x0a;
    case 0x72: return 0x0d;
    case 0x74: return 0x09;
    case 0x75: {
      let codeUnit = 0;
      for (let index = 0; index < 4; index += 1) {
        const hex = await cursor.read();
        const value = hex === undefined ? undefined : hexValue(hex);
        if (value === undefined) throw new Error("stored artifact JSON has an invalid unicode escape");
        codeUnit = codeUnit * 16 + value;
      }
      return codeUnit;
    }
    default: throw new Error("stored artifact JSON has an invalid escape");
  }
}

interface JsonStringResult {
  readonly ascii: string | undefined;
  readonly start: number;
  readonly end: number;
  readonly matchesExpected: boolean | undefined;
}

export async function readJsonString(
  cursor: ByteCursor,
  collectLimit = 0,
  expected?: string,
): Promise<JsonStringResult> {
  await expectByte(cursor, 0x22, "a string");
  const start = cursor.offset;
  let ascii = "";
  let collect = collectLimit > 0;
  let expectedIndex = 0;
  let matchesExpected = expected === undefined ? undefined : true;
  while (true) {
    const before = cursor.offset;
    const byte = await cursor.read();
    if (byte === undefined) throw new Error("stored artifact JSON has an unterminated string");
    if (byte === 0x22) {
      if (matchesExpected === true && expectedIndex !== expected?.length) matchesExpected = false;
      return { ascii: collect ? ascii : undefined, start, end: before, matchesExpected };
    }
    if (byte < 0x20) throw new Error("stored artifact JSON string contains an unescaped control byte");
    const codeUnit = byte === 0x5c ? await readEscape(cursor) : byte;
    if (matchesExpected === true && codeUnit !== expected?.charCodeAt(expectedIndex)) matchesExpected = false;
    expectedIndex += 1;
    if (!collect) continue;
    if (codeUnit > 0x7f || ascii.length >= collectLimit) {
      collect = false;
      ascii = "";
    } else {
      ascii += String.fromCharCode(codeUnit);
    }
  }
}

async function readInteger(cursor: ByteCursor) {
  let value = 0;
  const first = await cursor.peek();
  if (first === 0x30) {
    await cursor.read();
    const next = await cursor.peek();
    if (next !== undefined && next >= 0x30 && next <= 0x39) throw new Error("stored artifact JSON has a leading-zero number");
  } else if (first !== undefined && first >= 0x31 && first <= 0x39) {
    while (true) {
      const digit = await cursor.peek();
      if (digit === undefined || digit < 0x30 || digit > 0x39) break;
      await cursor.read();
      value = value * 10 + (digit - 0x30);
    }
  } else {
    throw new Error("stored artifact JSON has an invalid number");
  }
  return value;
}

async function readExponent(cursor: ByteCursor) {
  let exponentValue = 0;
  let exponentNegative = false;
  const exponent = await cursor.peek();
  if (exponent === 0x65 || exponent === 0x45) {
    await cursor.read();
    const sign = await cursor.peek();
    if (sign === 0x2b || sign === 0x2d) {
      exponentNegative = sign === 0x2d;
      await cursor.read();
    }
    const digit = await cursor.peek();
    if (digit === undefined || digit < 0x30 || digit > 0x39) throw new Error("stored artifact JSON has an invalid exponent");
    while (true) {
      const exponentDigit = await cursor.peek();
      if (exponentDigit === undefined || exponentDigit < 0x30 || exponentDigit > 0x39) break;
      await cursor.read();
      exponentValue = Math.min(10_000, exponentValue * 10 + (exponentDigit - 0x30));
    }
  }
  return { exponentValue, exponentNegative };
}

export async function readNumber(cursor: ByteCursor): Promise<number> {
  let negative = false;
  if (await cursor.peek() === 0x2d) {
    negative = true;
    await cursor.read();
  }
  let value = await readInteger(cursor);
  let fractionScale = 0.1;
  if (await cursor.peek() === 0x2e) {
    await cursor.read();
    const digit = await cursor.peek();
    if (digit === undefined || digit < 0x30 || digit > 0x39) throw new Error("stored artifact JSON has an invalid fraction");
    while (true) {
      const fractionDigit = await cursor.peek();
      if (fractionDigit === undefined || fractionDigit < 0x30 || fractionDigit > 0x39) break;
      await cursor.read();
      value += (fractionDigit - 0x30) * fractionScale;
      fractionScale *= 0.1;
    }
  }
  const { exponentValue, exponentNegative } = await readExponent(cursor);
  const scaled = value === 0
    ? 0
    : exponentValue === 0
    ? value
    : value * (10 ** (exponentNegative ? -exponentValue : exponentValue));
  return negative ? -scaled : scaled;
}

export async function readLiteral(cursor: ByteCursor, literal: string): Promise<void> {
  for (const character of literal) await expectByte(cursor, character.charCodeAt(0), literal);
}
