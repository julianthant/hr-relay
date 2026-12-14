import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { type RuntimeAdmission } from "../admission/admission.js";
import { type ArtifactRef } from "../../../models/artifacts/artifacts.js";
import type { ServerVerifiedArtifactReaderOptions } from "./server-verified-artifact-reader.js";
import {
  IO_CHUNK_BYTES,
  VerifiedArtifactOperationalError,
  VerifiedArtifactSourceMissingError,
  writeAll,
  operationalFailure,
  injectOperationalFault,
  primaryFirstAggregate,
  closeTransientHandle,
} from "./verified-artifact-io.js";

export interface ReaderRoots {
  readonly artifactRoot: string;
  readonly scratchRoot: string;
}

async function rejectSymlink(path: string, label: string): Promise<void> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error(`${label} cannot be a symbolic link`);
    if (!stat.isDirectory()) throw new Error(`${label} must be a directory`);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

export async function initializeRoots(admission: RuntimeAdmission): Promise<ReaderRoots> {
  admission.assertWritable();
  const artifactPath = admission.artifactRoot;
  const scratchPath = join(admission.stateRoot, "scratch");
  admission.checks.assertArtifactRoot(artifactPath);
  admission.checks.assertStateRoot(scratchPath);
  await rejectSymlink(artifactPath, "rebuild artifact root");
  admission.assertLive();
  await rejectSymlink(scratchPath, "verified-byte scratch root");
  admission.assertLive();
  admission.assertLive();
  return Object.freeze({ artifactRoot: artifactPath, scratchRoot: scratchPath });
}

export async function createAnonymousScratch(
  root: string,
  kind: "snapshot" | "prepared",
  options: Pick<ServerVerifiedArtifactReaderOptions, "injectFault" | "observeHandleClosed">,
): Promise<FileHandle> {
  await rejectSymlink(root, "verified-byte scratch root");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, `verified-byte.${String(process.pid)}.${randomUUID()}.tmp`);
  let handle: FileHandle;
  try {
    handle = await open(path, "wx+", 0o600);
  } catch (error: unknown) {
    throw operationalFailure(error);
  }
  try {
    injectOperationalFault(options.injectFault, "scratch-unlink");
    await unlink(path);
    return handle;
  } catch (error: unknown) {
    let primary = error;
    try {
      await closeTransientHandle(handle, kind, options);
    } catch (cleanup: unknown) {
      primary = primaryFirstAggregate(primary, cleanup, "verified-byte scratch unlink and close both failed");
    }
    try {
      await unlink(path);
    } catch (cleanup: unknown) {
      if (!(cleanup instanceof Error && "code" in cleanup && cleanup.code === "ENOENT")) {
        primary = primaryFirstAggregate(primary, cleanup, "verified-byte scratch failure and name cleanup both failed");
      }
    }
    throw operationalFailure(primary);
  }
}

type SnapshotHooks = {
  observeIo: ServerVerifiedArtifactReaderOptions["observeIo"];
  injectFault: ServerVerifiedArtifactReaderOptions["injectFault"];
  observeHandleClosed: ServerVerifiedArtifactReaderOptions["observeHandleClosed"];
};

async function checkSource(source: FileHandle, { injectFault, observeHandleClosed }: Omit<SnapshotHooks, "observeIo">) {
  let sourceStat: Awaited<ReturnType<FileHandle["stat"]>>;
  try {
    sourceStat = await source.stat();
  } catch (error: unknown) {
    try {
      await closeTransientHandle(source, "source", { injectFault, observeHandleClosed });
    } catch (cleanup: unknown) {
      throw primaryFirstAggregate(error, cleanup, "artifact source stat and cleanup both failed");
    }
    throw error;
  }
  if (!sourceStat.isFile()) {
    const primary = new VerifiedArtifactOperationalError({
      cause: new Error("verified artifact source is not a regular file"),
    });
    try {
      await closeTransientHandle(source, "source", { injectFault, observeHandleClosed });
    } catch (cleanup: unknown) {
      throw primaryFirstAggregate(primary, cleanup, "non-regular artifact source and cleanup both failed");
    }
    throw primary;
  }
}

async function snapshotScratch(source: FileHandle, roots: ReaderRoots, { injectFault, observeHandleClosed }: Omit<SnapshotHooks, "observeIo">) {
  let snapshot: FileHandle;
  try {
    snapshot = await createAnonymousScratch(
      roots.scratchRoot,
      "snapshot",
      { injectFault, observeHandleClosed },
    );
  } catch (error: unknown) {
    try {
      await closeTransientHandle(source, "source", { injectFault, observeHandleClosed });
    } catch (cleanup: unknown) {
      throw primaryFirstAggregate(error, cleanup, "artifact snapshot creation and source cleanup both failed");
    }
    throw error;
  }
  return snapshot;
}

export async function snapshotArtifact(
  roots: ReaderRoots,
  ref: ArtifactRef,
  signal: AbortSignal | undefined,
  { observeIo, injectFault, observeHandleClosed }: SnapshotHooks,
): Promise<FileHandle> {
  signal?.throwIfAborted();
  let source: FileHandle;
  try {
    source = await open(
      join(roots.artifactRoot, `${ref.sha256}.artifact`),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error: unknown) {
    if (isPhysicalObjectMissing(error)) throw new VerifiedArtifactSourceMissingError({ cause: error });
    throw operationalFailure(error);
  }
  await checkSource(source, { injectFault, observeHandleClosed });
  const snapshot = await snapshotScratch(source, roots, { injectFault, observeHandleClosed });
  return copySnapshot(source, snapshot, signal, { observeIo, injectFault, observeHandleClosed });
}

async function copySnapshot(source: FileHandle, snapshot: FileHandle, signal: AbortSignal | undefined,
  { observeIo, injectFault, observeHandleClosed }: SnapshotHooks): Promise<FileHandle> {
  let offset = 0;
  let sourceClosed = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      injectOperationalFault(injectFault, "source-read");
      const buffer = Buffer.allocUnsafe(IO_CHUNK_BYTES);
      const { bytesRead } = await source.read(buffer, 0, buffer.byteLength, offset);
      if (bytesRead === 0) break;
      observeIo?.("source-read", bytesRead);
      injectOperationalFault(injectFault, "snapshot-write");
      await writeAll(snapshot, buffer.subarray(0, bytesRead), offset);
      observeIo?.("snapshot-write", bytesRead);
      offset += bytesRead;
    }
    await closeTransientHandle(
      source,
      "source",
      { injectFault, observeHandleClosed },
      () => {
        sourceClosed = true;
      },
    );
    injectOperationalFault(injectFault, "snapshot-sync");
    await snapshot.sync();
    return snapshot;
  } catch (error: unknown) {
    let primary = error;
    if (!sourceClosed) {
      try {
        await closeTransientHandle(source, "source", { injectFault, observeHandleClosed });
      } catch (cleanup: unknown) {
        primary = primaryFirstAggregate(error, cleanup, "artifact snapshot and source cleanup both failed");
      }
    }
    try {
      await closeTransientHandle(snapshot, "snapshot", { injectFault, observeHandleClosed });
    } catch (cleanup: unknown) {
      throw primaryFirstAggregate(primary, cleanup, "artifact snapshot and cleanup both failed");
    }
    throw primary;
  }
}

function isPhysicalObjectMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
