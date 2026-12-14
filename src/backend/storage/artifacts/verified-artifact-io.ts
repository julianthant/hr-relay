import { type FileHandle } from "node:fs/promises";
import type { ServerVerifiedArtifactReaderOptions, VerifiedArtifactFaultPoint } from "./server-verified-artifact-reader.js";

export const IO_CHUNK_BYTES = 64 * 1024;

export class VerifiedArtifactOperationalError extends Error {
  constructor(options?: ErrorOptions) {
    super("verified artifact storage operation failed", options);
    this.name = "VerifiedArtifactOperationalError";
  }
}

export class VerifiedArtifactSourceMissingError extends Error {
  constructor(options?: ErrorOptions) {
    super("verified artifact source is missing", options);
    this.name = "VerifiedArtifactSourceMissingError";
  }
}

export async function writeAll(handle: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  let written = 0;
  while (written < bytes.byteLength) {
    const result = await handle.write(bytes, written, bytes.byteLength - written, position + written);
    if (result.bytesWritten === 0) {
      throw new VerifiedArtifactOperationalError({
        cause: new Error("verified-byte scratch write made no progress"),
      });
    }
    written += result.bytesWritten;
  }
}

export function operationalFailure(error: unknown): VerifiedArtifactOperationalError {
  return error instanceof VerifiedArtifactOperationalError
    ? error
    : new VerifiedArtifactOperationalError({ cause: error });
}

export function injectOperationalFault(
  injectFault: ServerVerifiedArtifactReaderOptions["injectFault"],
  point: VerifiedArtifactFaultPoint,
): void {
  try {
    injectFault?.(point);
  } catch (error: unknown) {
    throw operationalFailure(error);
  }
}

export function primaryFirstAggregate(primary: unknown, cleanup: unknown, message: string): AggregateError {
  return new AggregateError([primary, cleanup], message, { cause: primary });
}

export async function closeTransientHandle(
  handle: FileHandle,
  kind: "source" | "snapshot" | "prepared",
  options: Pick<ServerVerifiedArtifactReaderOptions, "injectFault" | "observeHandleClosed">,
  onActualClose?: () => void,
): Promise<void> {
  let injected: unknown;
  try {
    options.injectFault?.(`${kind}-close`);
  } catch (error: unknown) {
    injected = error;
  }
  try {
    await handle.close();
  } catch (cleanup: unknown) {
    if (injected !== undefined) {
      throw primaryFirstAggregate(injected, cleanup, `verified artifact ${kind} injected close and actual close both failed`);
    }
    throw operationalFailure(cleanup);
  }
  onActualClose?.();
  options.observeHandleClosed?.(kind, handle);
  if (injected !== undefined) throw operationalFailure(injected);
}
