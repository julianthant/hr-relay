import { type FileHandle } from "node:fs/promises";
import { type RuntimeAdmission } from "../admission/admission.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { ArtifactRefSchema, type ArtifactRef } from "../../../models/artifacts/artifacts.js";
import {
  IO_CHUNK_BYTES,
  VerifiedArtifactOperationalError,
  VerifiedArtifactSourceMissingError,
  operationalFailure,
  injectOperationalFault,
  primaryFirstAggregate,
  closeTransientHandle,
} from "./verified-artifact-io.js";
import { type ReaderRoots, initializeRoots, createAnonymousScratch, snapshotArtifact } from "./artifact-snapshot.js";
import { verifyPrepared, inspectSnapshot } from "./artifact-payload.js";
import { createLease } from "./verified-byte-lease.js";

export type VerifiedArtifactIoKind = "source-read" | "snapshot-write" | "prepared-write" | "prepared-read";
export type VerifiedArtifactMemoryPhase = "snapshot" | "parse-and-decode" | "prepared-verify" | "lease-read";
export type VerifiedArtifactFaultPoint =
  | "scratch-unlink"
  | "source-read"
  | "snapshot-write"
  | "snapshot-sync"
  | "prepared-write"
  | "prepared-sync"
  | "prepared-read"
  | "source-close"
  | "snapshot-close"
  | "prepared-close"
  | "lease-read"
  | "lease-close";

export interface ServerVerifiedArtifactReaderOptions {
  readonly admission: RuntimeAdmission;
  readonly observeIo?: (kind: VerifiedArtifactIoKind, bytes: number) => void;
  readonly observeRetainedBytes?: (phase: VerifiedArtifactMemoryPhase, bytes: number) => void;
  readonly injectFault?: (point: VerifiedArtifactFaultPoint) => void;
  readonly observeLeaseClosed?: () => void;
  readonly observeHandleClosed?: (
    kind: "source" | "snapshot" | "prepared",
    handle: FileHandle,
  ) => void;
}

export interface VerifiedByteLease {
  readonly ref: ArtifactRef;
  takeBody(): Promise<ReadableStream<Uint8Array>>;
  dispose(): Promise<void>;
}

export interface ServerVerifiedArtifactReader {
  verify(ref: ArtifactRef, signal?: AbortSignal): Promise<void>;
  prepare(ref: ArtifactRef, signal?: AbortSignal): Promise<VerifiedByteLease>;
}

function isAborted(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && error === signal.reason;
}

function hasNodeIoFailure(error: unknown, seen = new Set<unknown>()): boolean {
  if (seen.has(error)) return false;
  seen.add(error);
  if (error instanceof AggregateError) {
    if (error.errors.some((nested) => hasNodeIoFailure(nested, seen))) return true;
  }
  if (error instanceof Error) {
    if ("code" in error && typeof error.code === "string" && error.code !== "ABORT_ERR") return true;
    if (error.cause !== undefined && hasNodeIoFailure(error.cause, seen)) return true;
  }
  return false;
}

function hasOperationalFailure(error: unknown, seen = new Set<unknown>()): boolean {
  if (seen.has(error)) return false;
  seen.add(error);
  if (error instanceof VerifiedArtifactOperationalError) return true;
  if (error instanceof AggregateError) {
    if (error.errors.some((nested) => hasOperationalFailure(nested, seen))) return true;
  }
  return error instanceof Error
    && error.cause !== undefined
    && hasOperationalFailure(error.cause, seen);
}

type Inspection = { options: ServerVerifiedArtifactReaderOptions; admission: RuntimeAdmission; signal: AbortSignal | undefined; ref: ArtifactRef };

async function inspectCopy({ options, admission, signal, ref }: Inspection, roots: ReaderRoots, snapshot: FileHandle, retain: boolean) {
  let prepared: FileHandle | undefined;
  let snapshotClosed = false;
  try {
    admission.assertLive();
    if (retain) {
      prepared = await createAnonymousScratch(
        roots.scratchRoot,
        "prepared",
        { injectFault: options.injectFault, observeHandleClosed: options.observeHandleClosed },
      );
    }
    options.observeRetainedBytes?.("parse-and-decode", IO_CHUNK_BYTES * 4);
    await inspectSnapshot(snapshot, ref, { prepared, signal, observeIo: options.observeIo, injectFault: options.injectFault });
    admission.assertLive();
    await closeTransientHandle(snapshot, "snapshot", options, () => {
      snapshotClosed = true;
    });
    if (prepared === undefined) return undefined;
    injectOperationalFault(options.injectFault, "prepared-sync");
    await prepared.sync();
    options.observeRetainedBytes?.("prepared-verify", IO_CHUNK_BYTES);
    await verifyPrepared(prepared, ref, signal, { observeIo: options.observeIo, injectFault: options.injectFault });
    admission.assertLive();
    signal?.throwIfAborted();
    return createLease(prepared, ref, admission, {
      observeIo: options.observeIo, injectFault: options.injectFault, observeLeaseClosed: options.observeLeaseClosed,
      observeRetainedBytes: options.observeRetainedBytes,
    });
  } catch (error: unknown) {
    return failInspection(error, options, signal, { snapshot, snapshotClosed, prepared });
  }
}

async function failInspection(error: unknown, options: ServerVerifiedArtifactReaderOptions, signal: AbortSignal | undefined,
  { snapshot, snapshotClosed, prepared }: { snapshot: FileHandle; snapshotClosed: boolean; prepared: FileHandle | undefined }): Promise<never> {
  let primary = error;
  if (!snapshotClosed) {
    try {
      await closeTransientHandle(snapshot, "snapshot", options);
    } catch (cleanup: unknown) {
      primary = primaryFirstAggregate(
        error,
        cleanup,
        "verified artifact inspection and snapshot cleanup both failed",
      );
    }
  }
  if (prepared !== undefined) {
    try {
      await closeTransientHandle(prepared, "prepared", options);
    } catch (cleanup: unknown) {
      primary = primaryFirstAggregate(
        primary,
        cleanup,
        "verified artifact inspection and prepared cleanup both failed",
      );
    }
  }
  if (isAborted(primary, signal)) throw primary;
  if (hasOperationalFailure(primary) || hasNodeIoFailure(primary)) {
    throw operationalFailure(primary);
  }
  throw primary;
}

async function inspectArtifact(
  { options, admission, rootsPromise }: { options: ServerVerifiedArtifactReaderOptions; admission: RuntimeAdmission; rootsPromise: Promise<ReaderRoots> },
  refInput: ArtifactRef,
  signal: AbortSignal | undefined,
  retain: boolean,
): Promise<VerifiedByteLease | undefined> {
  admission.assertLive();
  admission.checks.assertArtifactRoot(admission.artifactRoot);
  admission.checks.assertStateRoot(admission.stateRoot);
  const ref = ArtifactRefSchema.parse(refInput);
  let roots: ReaderRoots;
  try {
    roots = await rootsPromise;
    admission.assertLive();
  } catch (error: unknown) {
    if (isAborted(error, signal)) throw error;
    throw operationalFailure(error);
  }
  let snapshot: FileHandle;
  try {
    options.observeRetainedBytes?.("snapshot", IO_CHUNK_BYTES);
    snapshot = await snapshotArtifact(roots, ref, signal, {
      observeIo: options.observeIo, injectFault: options.injectFault, observeHandleClosed: options.observeHandleClosed,
    });
  } catch (error: unknown) {
    if (isAborted(error, signal) || error instanceof VerifiedArtifactSourceMissingError) throw error;
    throw operationalFailure(error);
  }
  return inspectCopy({ options, admission, signal, ref }, roots, snapshot, retain);
}

export function createServerVerifiedArtifactReader(
  options: ServerVerifiedArtifactReaderOptions,
): ServerVerifiedArtifactReader & { readonly ready: Promise<void> } {
  const admission = requireRuntimeAdmission(options.admission);
  admission.assertWritable();
  const rootsPromise = initializeRoots(admission);
  const inspect = (ref: ArtifactRef, signal: AbortSignal | undefined, retain: boolean) =>
    inspectArtifact({ options, admission, rootsPromise }, ref, signal, retain);
  const reader: ServerVerifiedArtifactReader & { readonly ready: Promise<void> } = {
    get ready(): Promise<void> {
      return rootsPromise.then(() => { admission.assertLive(); });
    },
    async verify(ref: ArtifactRef, signal?: AbortSignal) {
      await inspect(ref, signal, false);
    },
    async prepare(ref: ArtifactRef, signal?: AbortSignal) {
      const lease = await inspect(ref, signal, true);
      if (lease === undefined) throw new Error("verified artifact prepare did not produce a lease");
      return lease;
    },
  };
  return Object.freeze(reader);
}

export { VerifiedArtifactOperationalError, VerifiedArtifactSourceMissingError } from "./verified-artifact-io.js";
