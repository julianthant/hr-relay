import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { assertMaintenanceCustodyAvailable } from "../maintenance/custody-availability.js";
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
import { assertDiagnosticPublication, diagnosticGroup, inspectDiagnosticStage, assertDiagnosticStage, removeDiagnosticGroup, stageDiagnostic } from "./diagnostic-stage.js";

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

export function reclaimDiagnosticStages(admission: RuntimeAdmission,
  referenced: (ref: ArtifactRef, stages: readonly ArtifactRef[]) => boolean | "unresolved", operation?: OfflineMaintenanceOperation): number {
  const assertOwner = () => {
    admission.checks.assertExclusive();
    if (activeWrites.has(admission.artifactRoot)) throw new Error("diagnostic-stage-writers-active");
    if (operation === undefined) admission.assertWritable();
    else {
      const lifetime = admission.lifetime;
      const context = admission.readInstallationContext();
      if (!(lifetime instanceof RuntimeLifetimeLock) || context === undefined) throw new Error("diagnostic-stage-controller-required");
      lifetime.assertOfflineMaintenance(operation, context.workspace);
    }
  };
  assertOwner();
  let names: string[];
  try { names = readdirSync(admission.artifactRoot); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0; throw error; }
  if (admission.readInstallationContext() === undefined) throw new Error("diagnostic-stage-cleanup-installation-required");
  const candidates = names.filter(name => name.endsWith(".diagnostic.tmp"));
  if (candidates.length === 0) return 0;
  assertMaintenanceCustodyAvailable("diagnostic-cleanup");
  const stages = candidates.map(name => inspectDiagnosticStage(admission, join(admission.artifactRoot, name), "stage"));
  const inventory = Array.from(Map.groupBy(stages, stage => stage.ref.sha256).values(), siblings => diagnosticGroup(admission, siblings, referenced));
  for (const stage of stages) assertDiagnosticStage(admission, stage);
  for (const { final, retained } of inventory) if (final !== undefined) assertDiagnosticPublication(admission, final, retained === true);
  let removed = 0;
  for (const group of inventory) removed += removeDiagnosticGroup(admission, group, assertOwner);
  return removed;
}

const activeWrites = new Map<string, Map<Promise<void>, RuntimeAdmission>>();
const closedWriters = new WeakSet<RuntimeAdmission>();

export function beginArtifactWrite(admission: RuntimeAdmission) {
  if (closedWriters.has(admission)) throw new Error("artifact-writer-closed");
  const root = admission.artifactRoot;
  const pending = activeWrites.get(root) ?? new Map<Promise<void>, RuntimeAdmission>();
  const { promise, resolve } = Promise.withResolvers<void>();
  pending.set(promise, admission);
  activeWrites.set(root, pending);
  return () => {
    if (pending.delete(promise) && pending.size === 0) activeWrites.delete(root);
    resolve();
  };
}

export async function closeArtifactWrites(admission: RuntimeAdmission, purpose: "shutdown" | "logout" = "shutdown") {
  closedWriters.add(admission);
  const pending = activeWrites.get(admission.artifactRoot);
  if (pending === undefined) return;
  const owned = [...pending].filter(([, owner]) => owner === admission);
  if (purpose === "logout" && owned.length > 0) throw new Error("diagnostic-stage-writers-active");
  await Promise.all(owned.map(([write]) => write));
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
      const finish = beginArtifactWrite(admission);
      try {
        return await stageDiagnostic(admission, options, { source, metadataInput: metadata, retention, finish });
      } catch (error) {
        finish();
        throw error;
      }
    },
    async put(source: Uint8Array | Readable, metadata: ArtifactPutMetadata) {
      const finish = beginArtifactWrite(admission);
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
