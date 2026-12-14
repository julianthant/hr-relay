import { type FileHandle } from "node:fs/promises";
import { type RuntimeAdmission } from "../admission/admission.js";
import { type ArtifactRef } from "../../../models/artifacts/artifacts.js";
import type { ServerVerifiedArtifactReaderOptions, VerifiedByteLease } from "./server-verified-artifact-reader.js";
import {
  IO_CHUNK_BYTES,
  VerifiedArtifactOperationalError,
  operationalFailure,
  injectOperationalFault,
  primaryFirstAggregate,
} from "./verified-artifact-io.js";

type LeaseHooks = {
  observeIo: ServerVerifiedArtifactReaderOptions["observeIo"];
  injectFault: ServerVerifiedArtifactReaderOptions["injectFault"];
  observeLeaseClosed: ServerVerifiedArtifactReaderOptions["observeLeaseClosed"];
  observeRetainedBytes: ServerVerifiedArtifactReaderOptions["observeRetainedBytes"];
};

async function closeLease(handle: FileHandle, { injectFault, observeLeaseClosed }: LeaseHooks): Promise<void> {
  let injected: unknown;
  try {
    injectFault?.("lease-close");
  } catch (error: unknown) {
    injected = error;
  }
  try {
    await handle.close();
  } catch (cleanup: unknown) {
    if (injected !== undefined) {
      throw primaryFirstAggregate(injected, cleanup, "verified artifact injected close and actual close both failed");
    }
    throw operationalFailure(cleanup);
  }
  observeLeaseClosed?.();
  if (injected !== undefined) throw operationalFailure(injected);
}

export function createLease(
  handle: FileHandle,
  ref: ArtifactRef,
  admission: RuntimeAdmission,
  hooks: LeaseHooks,
): VerifiedByteLease {
  let taken = false;
  let closed = false;

  let closePromise: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    closed = true;
    closePromise = closeLease(handle, hooks);
    return closePromise;
  };
  return Object.freeze({
    ref: Object.freeze(ref),
    async takeBody() {
      try { admission.assertLive(); }
      catch (error: unknown) { await dispose(); throw error; }
      if (taken) throw new Error(`verified artifact ${ref.id} body lease is single-use`);
      if (closed) throw new Error(`verified artifact ${ref.id} body lease is disposed`);
      taken = true;
      return new ReadableStream<Uint8Array>({
        pull: leasePull(handle, ref, admission, { ...hooks, dispose, closed: () => closed }),
        async cancel() {
          await dispose();
        },
      });
    },
    dispose,
  });
}

function leasePull(handle: FileHandle, ref: ArtifactRef, admission: RuntimeAdmission,
  { observeIo, observeRetainedBytes, injectFault, dispose, closed }: LeaseHooks & { dispose: () => Promise<void>; closed: () => boolean }) {
  let offset = 0;
  return async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    try { admission.assertLive(); }
    catch (error: unknown) { await dispose(); controller.error(error); return; }
    if (closed()) {
      controller.error(new Error(`verified artifact ${ref.id} body lease closed before EOF`));
      return;
    }
    if (offset === ref.bytes) {
      try {
        await dispose();
        controller.close();
      } catch (error: unknown) {
        controller.error(error);
      }
      return;
    }
    try {
      injectOperationalFault(injectFault, "lease-read");
      observeRetainedBytes?.("lease-read", IO_CHUNK_BYTES * 2);
      const buffer = Buffer.allocUnsafe(Math.min(IO_CHUNK_BYTES, ref.bytes - offset));
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, offset);
      admission.assertLive();
      if (bytesRead === 0) {
        throw new VerifiedArtifactOperationalError({
          cause: new Error(`verified artifact ${ref.id} body ended before its authoritative length`),
        });
      }
      observeIo?.("prepared-read", bytesRead);
      offset += bytesRead;
      controller.enqueue(Uint8Array.from(buffer.subarray(0, bytesRead)));
    } catch (error: unknown) {
      try {
        await dispose();
        controller.error(error);
      } catch (cleanup: unknown) {
        controller.error(primaryFirstAggregate(error, cleanup, "verified artifact body and cleanup both failed"));
      }
    }
  };
}
