import type { OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { ArtifactIdSchema } from "../../../rules/identity/ids.js";
import { createHash, randomUUID } from "node:crypto";
import { constants, openSync, closeSync, lstatSync, unlinkSync, fsyncSync, readdirSync } from "node:fs";
import { link, open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { DiagnosticArtifactWriter } from "../../../workflow-kit/artifacts.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { ArtifactPutMetadataSchema, ArtifactRefSchema, type ArtifactPutMetadata, type ArtifactRef } from "../../../models/artifacts/artifacts.js";
import { StoredArtifactSchema, type ContentAddressedArtifactWriterOptions, rejectSymlink, initializeArtifactRoot, readStoredArtifact, syncDirectory, assertMatchingMediaType } from "./stored-artifact.js";
import { inspectDeletionFile, forgetDeletionProof } from "./artifact-deletion-proof.js";
import { deadArtifactTemp } from "./artifact-temp-owners.js";
import { syncArtifactDirectory, inspectStoredFile, inspectDiagnosticStage, assertDiagnosticStage, stageDiagnostic } from "./diagnostic-stage.js";

export { ArtifactReadClosureUnprovedError, decodeStoredArtifact, type ArtifactWriteFaultStep, type ContentAddressedArtifactWriterOptions } from "./stored-artifact.js";
export { inspectArtifactDeletionFile } from "./artifact-deletion-proof.js";
export { reclaimStartupArtifactStages } from "./artifact-temp-owners.js";

async function materialize(source: Uint8Array | Readable, admission: RuntimeAdmission): Promise<Uint8Array> {
  if (source instanceof Uint8Array) return Uint8Array.from(source);
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) {
    admission.assertReadable();
    if (typeof chunk === "string") chunks.push(Buffer.from(chunk));
    else if (chunk instanceof Uint8Array) chunks.push(Uint8Array.from(chunk));
    else throw new Error("artifact source emitted a non-byte chunk");
  }
  return Uint8Array.from(Buffer.concat(chunks));
}

export function removeArtifactDeletionFile(admission: RuntimeAdmission,
  captured: Readonly<{ref:ArtifactRef;storedSha256:string;storedBytes:number}>) {
  requireRuntimeAdmission(admission).assertWritable();
  let observed: ReturnType<typeof inspectDeletionFile>;
  try { observed = inspectDeletionFile(admission,captured.ref); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "already-absent" as const;
    throw error;
  }
  if (observed.storedSha256 !== captured.storedSha256 || observed.storedBytes !== captured.storedBytes) throw new Error("artifact-deletion-captured-bytes-mismatch");
  admission.assertReadable();
  const current = lstatSync(observed.path, { bigint: true });
  if (!current.isFile() || current.isSymbolicLink() || current.dev !== observed.device || current.ino !== observed.inode) throw new Error("artifact-deletion-custody-changed");
  unlinkSync(observed.path);
  forgetDeletionProof(observed.path);
  const directory = openSync(admission.artifactRoot,constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(directory); } finally { closeSync(directory); }
  return "removed" as const;
}

async function readIfPresent(admission: RuntimeAdmission, path: string, expectedDigest: string) {
  try {
    return { state: "present" as const, value: await readStoredArtifact(admission, path, expectedDigest) };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { state: "absent" as const };
    }
    throw error;
  }
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

async function reclaimDeadOwnerTemps(admission: RuntimeAdmission, root: string, sha256: string): Promise<void> {
  admission.assertWritable();
  for (const name of await readdir(root)) {
    admission.assertWritable();
    if (name.startsWith(`${sha256}.`) && deadArtifactTemp(name) !== undefined) await unlinkIfPresent(join(root, name));
  }
}

export function pendingDiagnosticArtifacts(admission: RuntimeAdmission, ordinaryOnly = false): readonly ArtifactRef[] {
  admission.assertReadable();
  admission.checks.assertArtifactRoot(admission.artifactRoot);
  let names: string[];
  try { names = readdirSync(admission.artifactRoot); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return []; throw error; }
  return names.filter(name => name.endsWith(".diagnostic.tmp")).flatMap(name => {
    let stage: ReturnType<typeof inspectDiagnosticStage>;
    try { stage = inspectDiagnosticStage(admission, join(admission.artifactRoot, name)); }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return []; throw error; }
    return !ordinaryOnly || stage.retention === "ordinary" ? [stage.ref] : [];
  });
}

export function reclaimDiagnosticStages(admission: RuntimeAdmission, referenced: (ref: ArtifactRef) => boolean, operation?: OfflineMaintenanceOperation): number {
  const assertOwner = () => {
    admission.checks.assertExclusive();
    if (operation === undefined) admission.assertWritable();
    else admission.machine.assertOfflineMaintenance(operation);
  };
  assertOwner();
  let names: string[];
  try { names = readdirSync(admission.artifactRoot); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0; throw error; }
  if (admission.readInstallationContext() === undefined) throw new Error("diagnostic-stage-cleanup-installation-required");
  const stages = names.filter(name => name.endsWith(".diagnostic.tmp")).map(name => inspectDiagnosticStage(admission, join(admission.artifactRoot, name), "stage"));
  const pinnedDigests = new Set(stages.filter(stage => stage.retention === "pinned").map(stage => stage.ref.sha256));
  const inventory = stages.map(stage => {
    const finalPath = join(admission.artifactRoot, `${stage.ref.sha256}.artifact`);
    let final: ReturnType<typeof inspectStoredFile> | undefined;
    try { final = inspectStoredFile(admission, finalPath, stage.ref.sha256, "reclaim"); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    const retained = referenced(final?.ref ?? stage.ref);
    if (retained && final === undefined) throw new Error("diagnostic-stage-referenced-publication-missing");
    const protectedPending = !retained && pinnedDigests.has(stage.ref.sha256);
    if (final !== undefined && !retained && !protectedPending && !stages.some(owner => owner.device === final.device
      && owner.inode === final.inode && owner.storedDigest === final.storedDigest)) {
      throw new Error("diagnostic-stage-shared-publication-unresolved");
    }
    return { stage, final, finalPath, retained, protectedPending };
  });
  for (const { stage } of inventory) assertDiagnosticStage(admission, stage);
  const removedFinals = new Set<string>();
  let removed = 0;
  for (const { stage, final, finalPath, retained, protectedPending } of inventory) {
    if (protectedPending) continue;
    if (final !== undefined && !removedFinals.has(finalPath)) {
      const current = inspectStoredFile(admission, finalPath, stage.ref.sha256, "reclaim");
      if (current.device !== final.device || current.inode !== final.inode || current.storedDigest !== final.storedDigest) throw new Error("diagnostic-final-custody-changed");
      assertOwner();
      if (retained) syncArtifactDirectory(admission.artifactRoot);
      else {
        unlinkSync(finalPath);
        removedFinals.add(finalPath);
      }
    }
    assertDiagnosticStage(admission, stage);
    assertOwner();
    unlinkSync(stage.path);
    syncArtifactDirectory(admission.artifactRoot);
    removed++;
  }
  return removed;
}

const writes = new WeakMap<RuntimeAdmission, { closing: boolean; pending: Set<Promise<void>> }>();

function beginWrite(admission: RuntimeAdmission) {
  const state = writes.get(admission) ?? { closing: false, pending: new Set<Promise<void>>() };
  if (state.closing) throw new Error("artifact-writer-closed");
  writes.set(admission, state);
  const { promise, resolve } = Promise.withResolvers<void>();
  state.pending.add(promise);
  return () => {
    state.pending.delete(promise);
    resolve();
  };
}

export async function closeArtifactWrites(admission: RuntimeAdmission) {
  const pending = writes.get(admission)?.pending ?? new Set<Promise<void>>();
  writes.set(admission, { closing: true, pending });
  await Promise.all(pending);
}

export function createContentAddressedArtifactWriter(
  options: ContentAddressedArtifactWriterOptions,
): DiagnosticArtifactWriter & { readonly ready: Promise<void> } {
  const admission = requireRuntimeAdmission(options.admission);
  admission.assertWritable();
  const inspectRoot = async () => {
    admission.checks.assertArtifactRoot(admission.artifactRoot);
    await rejectSymlink(admission.artifactRoot, "rebuild artifact root");
    admission.assertReadable();
    return admission.artifactRoot;
  };
  return Object.freeze({
    get ready(): Promise<void> {
      return inspectRoot().then(() => { admission.assertReadable(); });
    },
    async stageDiagnostic(source: Uint8Array, metadata: ArtifactPutMetadata, retention: "ordinary" | "pinned") {
      const finish = beginWrite(admission);
      try {
        return await stageDiagnostic(admission, options, { source, metadataInput: metadata, retention, finish });
      } catch (error) {
        finish();
        throw error;
      }
    },
    async put(source: Uint8Array | Readable, metadata: ArtifactPutMetadata) {
      const finish = beginWrite(admission);
      try { return await putArtifact(admission, options, source, metadata); }
      finally { finish(); }
    },
    async open(refInput: ArtifactRef) {
      admission.assertReadable();
      const ref = ArtifactRefSchema.parse(refInput);
      const root = await inspectRoot();
      admission.assertReadable();
      const path = join(root, `${ref.sha256}.artifact`);
      admission.checks.assertArtifactRoot(path);
      const stored = await readStoredArtifact(admission, path, ref.sha256);
      admission.assertReadable();
      if (stored.ref.id !== ref.id || stored.ref.bytes !== ref.bytes
        || stored.ref.mediaType !== ref.mediaType) {
        throw new Error(`artifact ${ref.id} metadata does not match stored content`);
      }
      return Readable.from((async function* () {
        admission.assertReadable();
        yield Uint8Array.from(stored.bytes);
      })());
    },
  });
}

function storedPayload(sha256: string, bytes: Uint8Array, metadata: ArtifactPutMetadata) {
  const ref = ArtifactRefSchema.parse({
    id: ArtifactIdSchema.parse(randomUUID()),
    sha256,
    bytes: bytes.byteLength,
    mediaType: metadata.mediaType,
  });
  const stored = StoredArtifactSchema.parse({
    ref,
    payloadBase64: Buffer.from(bytes).toString("base64"),
  });
  return { ref, stored };
}

async function putArtifact(admission: RuntimeAdmission, options: ContentAddressedArtifactWriterOptions,
  source: Uint8Array | Readable, metadataInput: ArtifactPutMetadata) {
  admission.assertWritable();
  const metadata = ArtifactPutMetadataSchema.parse(metadataInput);
  admission.assertReadable();
  const bytes = await materialize(source, admission);
  admission.assertReadable();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const root = await initializeArtifactRoot(admission);
  admission.assertReadable();
  const finalPath = join(root, `${sha256}.artifact`);
  admission.checks.assertArtifactRoot(finalPath);
  await reclaimDeadOwnerTemps(admission, root, sha256);
  admission.assertReadable();
  const existing = await readIfPresent(admission, finalPath, sha256);
  admission.assertReadable();
  if (existing.state === "present") {
    assertMatchingMediaType(existing.value, metadata);
    await syncDirectory(root);
    admission.assertReadable();
    return existing.value.ref;
  }

  return publishArtifact(admission, options, { root, finalPath, metadata, bytes, sha256 });
}

async function publishArtifact(admission: RuntimeAdmission, options: ContentAddressedArtifactWriterOptions,
  { root, finalPath, metadata, bytes, sha256 }: { root: string; finalPath: string; metadata: ArtifactPutMetadata; bytes: Uint8Array; sha256: string }) {
  const tempPath = join(root, `${sha256}.${process.pid}.${randomUUID()}.tmp`);
  let tempPresent = false;
  try {
    const { ref, stored } = storedPayload(sha256, bytes, metadata);
    admission.assertWritable();
    const handle = await open(tempPath, "wx", 0o600);
    tempPresent = true;
    try {
      admission.assertWritable();
      await handle.writeFile(JSON.stringify(stored), "utf8");
      admission.assertReadable();
      options.injectFault?.("temp-written");
      admission.assertWritable();
      await handle.sync();
      admission.assertReadable();
      options.injectFault?.("temp-synced");
    } finally {
      await handle.close();
    }
    let result = Object.freeze(ref);
    try {
      admission.assertReadable();
      await link(tempPath, finalPath);
      admission.assertReadable();
      options.injectFault?.("published");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      const winner = await readStoredArtifact(admission, finalPath, sha256);
      admission.assertReadable();
      assertMatchingMediaType(winner, metadata);
      result = winner.ref;
    }
    await unlink(tempPath);
    tempPresent = false;
    await syncDirectory(root);
    admission.assertReadable();
    options.injectFault?.("directory-synced");
    return result;
  } finally {
    if (tempPresent) await unlinkIfPresent(tempPath);
  }
}
