import { type FileHandle } from "node:fs/promises";
import { IO_CHUNK_BYTES, VerifiedArtifactOperationalError, writeAll } from "./verified-artifact-io.js";
import { ByteCursor, expectByte, skipWhitespace, readJsonString, readNumber, readLiteral } from "./artifact-json-tokens.js";

const ARRAY_VALUE_OR_CLOSE = 1;
const ARRAY_DELIMITER_OR_CLOSE = 2;
const OBJECT_KEY_OR_CLOSE = 3;
const OBJECT_DELIMITER_OR_CLOSE = 4;
const ARRAY_VALUE_AFTER_COMMA = 5;
const OBJECT_KEY_AFTER_COMMA = 6;

export class FileBackedJsonStack {
  readonly #handle: FileHandle;
  readonly #start: number;
  readonly #page = Buffer.allocUnsafe(IO_CHUNK_BYTES);
  #pageIndex = 0;
  #pageLength = 0;

  constructor(handle: FileHandle, start: number) {
    this.#handle = handle;
    this.#start = start;
  }

  get depth(): number {
    return this.#pageIndex * this.#page.byteLength + this.#pageLength;
  }

  async push(state: number): Promise<void> {
    if (this.#pageLength === this.#page.byteLength) {
      await writeAll(
        this.#handle,
        this.#page,
        this.#start + this.#pageIndex * this.#page.byteLength,
      );
      this.#pageIndex += 1;
      this.#pageLength = 0;
    }
    this.#page[this.#pageLength] = state;
    this.#pageLength += 1;
  }

  async top(): Promise<number> {
    if (this.#pageLength === 0) throw new Error("stored artifact JSON parser stack is empty");
    return this.#page[this.#pageLength - 1];
  }

  async replaceTop(state: number): Promise<void> {
    if (this.#pageLength === 0) throw new Error("stored artifact JSON parser stack is empty");
    this.#page[this.#pageLength - 1] = state;
  }

  async pop(): Promise<void> {
    if (this.#pageLength === 0) throw new Error("stored artifact JSON parser stack is empty");
    this.#pageLength -= 1;
    if (this.#pageLength !== 0 || this.#pageIndex === 0) return;
    this.#pageIndex -= 1;
    const { bytesRead } = await this.#handle.read(
      this.#page,
      0,
      this.#page.byteLength,
      this.#start + this.#pageIndex * this.#page.byteLength,
    );
    if (bytesRead !== this.#page.byteLength) {
      throw new VerifiedArtifactOperationalError({ cause: new Error("JSON parser stack page ended early") });
    }
    this.#pageLength = this.#page.byteLength;
  }
}

async function startValue(cursor: ByteCursor, stack: FileBackedJsonStack): Promise<boolean> {
  await skipWhitespace(cursor);
  const next = await cursor.peek();
  if (next === 0x22) {
    await readJsonString(cursor);
    return true;
  }
  if (next === 0x7b) {
    await cursor.read();
    await stack.push(OBJECT_KEY_OR_CLOSE);
    return false;
  }
  if (next === 0x5b) {
    await cursor.read();
    await stack.push(ARRAY_VALUE_OR_CLOSE);
    return false;
  }
  if (next === 0x74) await readLiteral(cursor, "true");
  else if (next === 0x66) await readLiteral(cursor, "false");
  else if (next === 0x6e) await readLiteral(cursor, "null");
  else await readNumber(cursor);
  return true;
}

async function readArrayValue(cursor: ByteCursor, stack: FileBackedJsonStack, state: number) {
  if (state === ARRAY_VALUE_OR_CLOSE && await cursor.peek() === 0x5d) {
    await cursor.read();
    await stack.pop();
  } else {
    await stack.replaceTop(ARRAY_DELIMITER_OR_CLOSE);
    await startValue(cursor, stack);
  }
}

async function readObjectKey(cursor: ByteCursor, stack: FileBackedJsonStack, state: number) {
  if (state === OBJECT_KEY_OR_CLOSE && await cursor.peek() === 0x7d) {
    await cursor.read();
    await stack.pop();
  } else {
    await readJsonString(cursor);
    await skipWhitespace(cursor);
    await expectByte(cursor, 0x3a, ":");
    await stack.replaceTop(OBJECT_DELIMITER_OR_CLOSE);
    await startValue(cursor, stack);
  }
}

export async function skipJsonValue(cursor: ByteCursor, stack: FileBackedJsonStack): Promise<void> {
  if (await startValue(cursor, stack)) return;
  while (stack.depth > 0) {
    await skipWhitespace(cursor);
    const state = await stack.top();
    if (state === ARRAY_VALUE_OR_CLOSE || state === ARRAY_VALUE_AFTER_COMMA) {
      await readArrayValue(cursor, stack, state);
    } else if (state === ARRAY_DELIMITER_OR_CLOSE) {
      const delimiter = await cursor.read();
      if (delimiter === 0x5d) await stack.pop();
      else if (delimiter === 0x2c) await stack.replaceTop(ARRAY_VALUE_AFTER_COMMA);
      else throw new Error("stored artifact JSON array expected comma or close");
    } else if (state === OBJECT_KEY_OR_CLOSE || state === OBJECT_KEY_AFTER_COMMA) {
      await readObjectKey(cursor, stack, state);
    } else if (state === OBJECT_DELIMITER_OR_CLOSE) {
      const delimiter = await cursor.read();
      if (delimiter === 0x7d) await stack.pop();
      else if (delimiter === 0x2c) await stack.replaceTop(OBJECT_KEY_AFTER_COMMA);
      else throw new Error("stored artifact JSON object expected comma or close");
    } else {
      throw new VerifiedArtifactOperationalError({ cause: new Error("JSON parser stack state is invalid") });
    }
  }
}
