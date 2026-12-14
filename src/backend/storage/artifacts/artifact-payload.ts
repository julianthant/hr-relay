import { createHash } from "node:crypto";
import { type FileHandle } from "node:fs/promises";
import { ArtifactRefSchema, type ArtifactRef } from "../../../models/artifacts/artifacts.js";
import type { ServerVerifiedArtifactReaderOptions } from "./server-verified-artifact-reader.js";
import { IO_CHUNK_BYTES, VerifiedArtifactOperationalError, writeAll, injectOperationalFault } from "./verified-artifact-io.js";
import { ByteCursor, hexValue } from "./artifact-json-tokens.js";
import { type PayloadSpan, parseEnvelope } from "./artifact-envelope.js";

type PayloadObservers = { observeIo: ServerVerifiedArtifactReaderOptions["observeIo"]; injectFault: ServerVerifiedArtifactReaderOptions["injectFault"] };
type PayloadOptions = PayloadObservers & { prepared: FileHandle | undefined; signal: AbortSignal | undefined };

function base64Value(byte: number): number | undefined {
  if (byte >= 0x41 && byte <= 0x5a) return byte - 0x41;
  if (byte >= 0x61 && byte <= 0x7a) return byte - 0x61 + 26;
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30 + 52;
  if (byte === 0x2b) return 62;
  if (byte === 0x2f) return 63;
  return undefined;
}

function decodeEscape(byte: number) {
  const escapedByte = byte === 0x22 || byte === 0x5c || byte === 0x2f ? byte
    : byte === 0x62 ? 0x08
      : byte === 0x66 ? 0x0c
        : byte === 0x6e ? 0x0a
          : byte === 0x72 ? 0x0d
            : byte === 0x74 ? 0x09
              : undefined;
  if (escapedByte === undefined) throw new Error("artifact payload has an invalid JSON escape");
  return escapedByte;
}

function assertAscii(byte: number): void {
  if (byte > 0x7f) throw new Error("artifact payload is not canonical base64");
}

function decodeChunk(sourceChunk: Uint8Array, state: { escaped: boolean; unicodeDigits: number; codeUnit: number }) {
  const decoded = Buffer.allocUnsafe(sourceChunk.byteLength);
  let decodedLength = 0;
  for (const byte of sourceChunk) {
    if (state.unicodeDigits > 0) {
      const value = hexValue(byte);
      if (value === undefined) throw new Error("artifact payload has an invalid unicode escape");
      state.codeUnit = state.codeUnit * 16 + value;
      state.unicodeDigits -= 1;
      if (state.unicodeDigits === 0) {
        assertAscii(state.codeUnit);
        decoded[decodedLength] = state.codeUnit;
        decodedLength += 1;
      }
      continue;
    }
    if (state.escaped) {
      state.escaped = false;
      if (byte === 0x75) {
        state.unicodeDigits = 4;
        state.codeUnit = 0;
        continue;
      }
      const escapedByte = decodeEscape(byte);
      decoded[decodedLength] = escapedByte;
      decodedLength += 1;
      continue;
    }
    if (byte === 0x5c) {
      state.escaped = true;
      continue;
    }
    assertAscii(byte);
    decoded[decodedLength] = byte;
    decodedLength += 1;
  }
  return decoded.subarray(0, decodedLength);
}

async function decodeStringSpan(
  handle: FileHandle,
  span: PayloadSpan,
  signal: AbortSignal | undefined,
  onChunk: (bytes: Uint8Array) => Promise<void>,
): Promise<void> {
  const cursor = new ByteCursor(handle, span.start, span.end, signal);
  const state = { escaped: false, unicodeDigits: 0, codeUnit: 0 };
  while (cursor.offset < span.end) {
    const sourceChunk = await cursor.readChunk();
    if (sourceChunk === undefined) throw new Error("stored artifact payload string ended early");
    const decoded = decodeChunk(sourceChunk, state);
    if (decoded.length > 0) await onChunk(decoded);
  }
  if (state.escaped) throw new Error("artifact payload has an incomplete JSON escape");
  if (state.unicodeDigits !== 0) throw new Error("artifact payload has an invalid unicode escape");
}

function flushQuartet(quartet: Buffer, ref: ArtifactRef, emit: (byte: number) => void): boolean {
  const [a, b, c, d] = quartet;
  if (a === 0x3d || b === 0x3d) throw new Error(`artifact ${ref.id} has invalid base64 padding`);
  const av = base64Value(a);
  const bv = base64Value(b);
  if (av === undefined || bv === undefined) throw new Error(`artifact ${ref.id} has invalid base64 payload`);
  if (c === 0x3d) {
    if (d !== 0x3d || (bv & 0x0f) !== 0) throw new Error(`artifact ${ref.id} has invalid base64 padding`);
    emit((av << 2) | (bv >> 4));
  } else {
    const cv = base64Value(c);
    if (cv === undefined) throw new Error(`artifact ${ref.id} has invalid base64 payload`);
    if (d === 0x3d) {
      if ((cv & 0x03) !== 0) throw new Error(`artifact ${ref.id} has invalid base64 padding`);
      emit((av << 2) | (bv >> 4));
      emit(((bv & 0x0f) << 4) | (cv >> 2));
    } else {
      const dv = base64Value(d);
      if (dv === undefined) throw new Error(`artifact ${ref.id} has invalid base64 payload`);
      emit((av << 2) | (bv >> 4));
      emit(((bv & 0x0f) << 4) | (cv >> 2));
      emit(((cv & 0x03) << 6) | dv);
    }
  }
  return c === 0x3d || d === 0x3d;
}

function payloadOutput(ref: ArtifactRef, prepared: FileHandle | undefined, { injectFault, observeIo }: PayloadObservers) {
  const digest = createHash("sha256");
  const quartet = Buffer.allocUnsafe(4);
  let outputOffset = 0;
  let persistedOffset = 0;
  const outputBuffer = Buffer.allocUnsafe(IO_CHUNK_BYTES - 1);
  let bufferedBytes = 0;
  const flushOutput = async (): Promise<void> => {
    if (bufferedBytes === 0) return;
    const chunk = outputBuffer.subarray(0, bufferedBytes);
    digest.update(chunk);
    if (prepared !== undefined) {
      injectOperationalFault(injectFault, "prepared-write");
      await writeAll(prepared, chunk, persistedOffset);
      observeIo?.("prepared-write", chunk.byteLength);
    }
    persistedOffset += chunk.byteLength;
    bufferedBytes = 0;
  };
  const emit = (byte: number): void => {
    if (outputOffset >= ref.bytes) throw new Error(`artifact ${ref.id} exceeds its authoritative byte size`);
    outputBuffer[bufferedBytes] = byte;
    bufferedBytes += 1;
    outputOffset += 1;
  };
  const finish = () => {
    if (outputOffset !== ref.bytes) throw new Error(`artifact ${ref.id} byte length does not match stored content`);
    if (digest.digest("hex") !== ref.sha256) throw new Error(`artifact ${ref.id} content digest does not match ${ref.sha256}`);
  };
  return { quartet, emit, flushOutput, full: () => bufferedBytes === outputBuffer.byteLength, finish };
}

async function verifyOrPreparePayload(
  snapshot: FileHandle,
  span: PayloadSpan,
  ref: ArtifactRef,
  { prepared, signal, observeIo, injectFault }: PayloadOptions,
): Promise<void> {
  const { quartet, emit, flushOutput, full, finish } = payloadOutput(ref, prepared, { injectFault, observeIo });
  let quartetLength = 0;
  let sawPadding = false;
  await decodeStringSpan(snapshot, span, signal, async (characters) => {
    signal?.throwIfAborted();
    for (const byte of characters) {
      if (sawPadding) throw new Error(`artifact ${ref.id} has data after base64 padding`);
      if (base64Value(byte) === undefined && byte !== 0x3d) throw new Error(`artifact ${ref.id} has invalid base64 payload`);
      quartet[quartetLength] = byte;
      quartetLength += 1;
      if (quartetLength === 4) {
        sawPadding = flushQuartet(quartet, ref, emit);
        quartetLength = 0;
        if (full()) await flushOutput();
      }
    }
  });
  if (quartetLength !== 0) throw new Error(`artifact ${ref.id} has non-canonical base64 length`);
  await flushOutput();
  finish();
}

export async function verifyPrepared(
  handle: FileHandle,
  ref: ArtifactRef,
  signal: AbortSignal | undefined,
  { observeIo, injectFault }: PayloadObservers,
): Promise<void> {
  const digest = createHash("sha256");
  let offset = 0;
  while (offset < ref.bytes) {
    signal?.throwIfAborted();
    injectOperationalFault(injectFault, "prepared-read");
    const buffer = Buffer.allocUnsafe(Math.min(IO_CHUNK_BYTES, ref.bytes - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, offset);
    if (bytesRead === 0) {
      throw new VerifiedArtifactOperationalError({
        cause: new Error(`artifact ${ref.id} prepared bytes ended early`),
      });
    }
    observeIo?.("prepared-read", bytesRead);
    digest.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  const extra = Buffer.allocUnsafe(1);
  if ((await handle.read(extra, 0, 1, offset)).bytesRead !== 0) {
    throw new VerifiedArtifactOperationalError({
      cause: new Error(`artifact ${ref.id} prepared bytes exceed their authority`),
    });
  }
  if (digest.digest("hex") !== ref.sha256) {
    throw new VerifiedArtifactOperationalError({
      cause: new Error(`artifact ${ref.id} prepared bytes failed verification`),
    });
  }
}

export async function inspectSnapshot(
  snapshot: FileHandle,
  expected: ArtifactRef,
  { prepared, signal, observeIo, injectFault }: PayloadOptions,
): Promise<void> {
  const envelope = await parseEnvelope(snapshot, expected, signal);
  if (envelope.hasUnknownProperty) throw new Error(`artifact ${expected.id} stored envelope has unknown properties`);
  const storedRef = ArtifactRefSchema.parse(envelope.ref);
  if (!envelope.refMediaTypeMatchesExpected
    || storedRef.id !== expected.id || storedRef.sha256 !== expected.sha256
    || storedRef.bytes !== expected.bytes || storedRef.mediaType !== expected.mediaType) {
    throw new Error(`artifact ${expected.id} metadata does not match stored content`);
  }
  if (envelope.payload?.state !== "string") throw new Error(`artifact ${expected.id} stored envelope lacks a string payload`);
  await verifyOrPreparePayload(snapshot, envelope.payload, expected, { prepared, signal, observeIo, injectFault });
}
