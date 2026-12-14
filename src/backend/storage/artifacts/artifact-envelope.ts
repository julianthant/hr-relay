import { type FileHandle } from "node:fs/promises";
import { type ArtifactRef } from "../../../models/artifacts/artifacts.js";
import { VerifiedArtifactOperationalError } from "./verified-artifact-io.js";
import { ByteCursor, expectByte, skipWhitespace, readJsonString, readNumber } from "./artifact-json-tokens.js";
import { FileBackedJsonStack, skipJsonValue } from "./artifact-json-stack.js";

export interface PayloadSpan {
  readonly state: "string";
  readonly start: number;
  readonly end: number;
}

type PayloadCandidate = PayloadSpan | Readonly<{ state: "invalid" }>;

interface ParsedEnvelope {
  readonly ref: unknown;
  readonly refMediaTypeMatchesExpected: boolean;
  readonly payload: PayloadCandidate | undefined;
  readonly hasUnknownProperty: boolean;
}

interface ParsedRefObject {
  readonly value: unknown;
  readonly mediaTypeMatchesExpected: boolean;
}

interface RefCandidate {
  id?: unknown;
  sha256?: unknown;
  bytes?: unknown;
  mediaType?: unknown;
}

async function readRefField(cursor: ByteCursor, stack: FileBackedJsonStack, expected: ArtifactRef,
  fields: { candidate: RefCandidate; unknown: boolean; mediaTypeMatchesExpected: boolean }) {
  const { candidate } = fields;
  const key = (await readJsonString(cursor, 32)).ascii;
  await skipWhitespace(cursor);
  await expectByte(cursor, 0x3a, ":");
  await skipWhitespace(cursor);
  if (key === "id" || key === "sha256") {
    if (await cursor.peek() === 0x22) candidate[key] = (await readJsonString(cursor, 512)).ascii;
    else {
      candidate[key] = undefined;
      await skipJsonValue(cursor, stack);
    }
  } else if (key === "mediaType") {
    if (await cursor.peek() === 0x22) {
      const comparison = await readJsonString(cursor, 0, expected.mediaType);
      candidate.mediaType = expected.mediaType;
      fields.mediaTypeMatchesExpected = comparison.matchesExpected === true;
    } else {
      candidate.mediaType = undefined;
      fields.mediaTypeMatchesExpected = false;
      await skipJsonValue(cursor, stack);
    }
  } else if (key === "bytes") {
    const next = await cursor.peek();
    if (next === 0x2d || (next !== undefined && next >= 0x30 && next <= 0x39)) {
      candidate.bytes = await readNumber(cursor);
    } else {
      candidate.bytes = undefined;
      await skipJsonValue(cursor, stack);
    }
  } else {
    fields.unknown = true;
    await skipJsonValue(cursor, stack);
  }
}

async function parseRefObject(
  cursor: ByteCursor,
  stack: FileBackedJsonStack,
  expected: ArtifactRef,
): Promise<ParsedRefObject> {
  await expectByte(cursor, 0x7b, "{");
  const candidate: RefCandidate = {};
  const fields = { candidate, unknown: false, mediaTypeMatchesExpected: true };
  await skipWhitespace(cursor);
  if (await cursor.peek() === 0x7d) {
    await cursor.read();
    return { value: candidate, mediaTypeMatchesExpected: true };
  }
  while (true) {
    await readRefField(cursor, stack, expected, fields);
    await skipWhitespace(cursor);
    const delimiter = await cursor.read();
    if (delimiter === 0x7d) break;
    if (delimiter !== 0x2c) throw new Error("stored artifact ref expected comma or close");
    await skipWhitespace(cursor);
  }
  return { value: fields.unknown ? undefined : candidate, mediaTypeMatchesExpected: fields.mediaTypeMatchesExpected };
}

type EnvelopeFields = { -readonly [K in keyof ParsedEnvelope]: ParsedEnvelope[K] };

async function readEnvelopeField(cursor: ByteCursor, stack: FileBackedJsonStack, expected: ArtifactRef, fields: EnvelopeFields) {
  const key = (await readJsonString(cursor, 64)).ascii;
  await skipWhitespace(cursor);
  await expectByte(cursor, 0x3a, ":");
  await skipWhitespace(cursor);
  if (key === "ref") {
    if (await cursor.peek() === 0x7b) {
      const parsedRef = await parseRefObject(cursor, stack, expected);
      fields.ref = parsedRef.value;
      fields.refMediaTypeMatchesExpected = parsedRef.mediaTypeMatchesExpected;
    }
    else {
      fields.ref = undefined;
      await skipJsonValue(cursor, stack);
    }
  } else if (key === "payloadBase64") {
    if (await cursor.peek() === 0x22) {
      const string = await readJsonString(cursor);
      fields.payload = { state: "string", start: string.start, end: string.end };
    } else {
      fields.payload = { state: "invalid" };
      await skipJsonValue(cursor, stack);
    }
  } else {
    fields.hasUnknownProperty = true;
    await skipJsonValue(cursor, stack);
  }
}

export async function parseEnvelope(
  handle: FileHandle,
  expected: ArtifactRef,
  signal: AbortSignal | undefined,
): Promise<ParsedEnvelope> {
  const sourceBytes = (await handle.stat()).size;
  if (!Number.isSafeInteger(sourceBytes)) {
    throw new VerifiedArtifactOperationalError({ cause: new Error("stored envelope size is not safely addressable") });
  }
  const cursor = new ByteCursor(handle, 0, sourceBytes, signal);
  const stack = new FileBackedJsonStack(handle, sourceBytes);
  await skipWhitespace(cursor);
  await expectByte(cursor, 0x7b, "{");
  const fields: EnvelopeFields = { ref: undefined, refMediaTypeMatchesExpected: true, payload: undefined, hasUnknownProperty: false };
  await skipWhitespace(cursor);
  if (await cursor.peek() !== 0x7d) {
    while (true) {
      await readEnvelopeField(cursor, stack, expected, fields);
      await skipWhitespace(cursor);
      const delimiter = await cursor.read();
      if (delimiter === 0x7d) break;
      if (delimiter !== 0x2c) throw new Error("stored artifact envelope expected comma or close");
      await skipWhitespace(cursor);
    }
  } else {
    await cursor.read();
  }
  await skipWhitespace(cursor);
  if (await cursor.read() !== undefined) throw new Error("stored artifact JSON has trailing content");
  return Object.freeze(fields);
}
