import { fileModified, fileChanged, descriptorStatus, fileStatus, asyncDescriptorStatus, privateFileNumber } from "../file-identity.js";
import { createHash, randomUUID } from "node:crypto";
import { constants, openSync, closeSync, readSync, unlinkSync, fsyncSync, linkSync } from "node:fs";
import { link, open } from "node:fs/promises";
import { basename, join } from "node:path";
import { privatePathRejects } from "../private-path.js";
import { z } from "zod";
import type { StagedDiagnosticArtifact } from "../../../workflow-kit/artifacts.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import { ArtifactPutMetadataSchema, ArtifactRefSchema, type ArtifactPutMetadata, type ArtifactRef } from "../../../models/artifacts/artifacts.js";
import {
  ARTIFACT_READ_FLAGS,
  StoredArtifactSchema,
  type ContentAddressedArtifactWriterOptions,
  initializeArtifactRoot,
  decodeStoredArtifact,
  syncDirectory,
  assertMatchingMediaType,
  diagnosticStageName,
} from "./stored-artifact.js";

export function syncArtifactDirectory(root: string): void {
  const descriptor = openSync(root, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

const MAX_DIAGNOSTIC_ENVELOPE_BYTES = Math.ceil(10 * 1024 * 1024 / 3) * 4 + 4096;

type ReadPurpose = "sync" | "stage" | "pending" | "reclaim" | "publish";

export function inspectStoredFile(admission: RuntimeAdmission, path: string, digest: string, purpose: ReadPurpose = "publish") {
  admission.checks.assertArtifactRoot(path);
  return inspectOwnedStoredFile(path, digest, purpose);
}

function readDiagnosticBytes(descriptor: number, size: number) {
  const buffer = Buffer.alloc(size + 1);
  let length = 0;
  while (length < buffer.byteLength) {
    const read = readSync(descriptor, buffer, length, buffer.byteLength - length, length);
    if (read === 0) break;
    length += read;
  }
  if (length !== size) throw new Error("diagnostic-stage-custody-changed");
  return buffer.subarray(0, length);
}

function sameStage(before: ReturnType<typeof descriptorStatus>, after: ReturnType<typeof descriptorStatus>) {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode
    && before.uid === after.uid && before.gid === after.gid && before.size === after.size && fileModified(before) === fileModified(after);
}

function allowsSecondLinkRelease(purpose: ReadPurpose, before: ReturnType<typeof descriptorStatus>, after: ReturnType<typeof descriptorStatus>) {
  return (purpose === "publish" || purpose === "pending") && privateFileNumber(before.nlink) === 2 && privateFileNumber(after.nlink) === 1;
}

function assertStagePath(path: string, status: { dev: number | bigint; ino: number | bigint }) {
  const pathStatus = fileStatus(path);
  if (!pathStatus.isFile() || pathStatus.isSymbolicLink() || pathStatus.dev !== status.dev || pathStatus.ino !== status.ino)
    throw new Error("diagnostic-stage-custody-changed");
}

function inspectOwnedStoredFile(path: string, digest: string, purpose: ReadPurpose = "stage") {
  const descriptor = openSync(path, ARTIFACT_READ_FLAGS);
  try {
    const status = descriptorStatus(descriptor);
    if (!status.isFile()) throw new Error("diagnostic-stage-not-regular");
    if (status.size > MAX_DIAGNOSTIC_ENVELOPE_BYTES) throw new Error("diagnostic-stage-size-exceeded");
    const stored = readDiagnosticBytes(descriptor, privateFileNumber(status.size));
    const after = descriptorStatus(descriptor);
    if (purpose === "pending" && privateFileNumber(after.nlink) === 0) assertStagePath(path, status);
    if (!sameStage(status, after)) throw new Error("diagnostic-stage-custody-changed");
    if (allowsSecondLinkRelease(purpose, status, after)) {
      if (!stored.equals(readDiagnosticBytes(descriptor, stored.length))) throw new Error("diagnostic-stage-custody-changed");
      const verified = descriptorStatus(descriptor);
      if (!sameStage(after, verified) || verified.nlink !== after.nlink || fileChanged(verified) !== fileChanged(after)) throw new Error("diagnostic-stage-custody-changed");
    } else if (after.nlink !== status.nlink || fileChanged(after) !== fileChanged(status)) throw new Error("diagnostic-stage-custody-changed");
    const decoded = decodeStoredArtifact(JSON.parse(stored.toString("utf8")) as unknown, digest);
    const storedDigest = createHash("sha256").update(stored).digest("hex");
    if (purpose === "sync") fsyncSync(descriptor);
    assertStagePath(path, status);
    return { path, device: status.dev, inode: status.ino, storedDigest, ...decoded };
  } finally { closeSync(descriptor); }
}

export function inspectDiagnosticStage(admission: RuntimeAdmission, path: string, purpose: "stage" | "pending" = "pending") {
  const match = diagnosticStageName.exec(basename(path));
  if (match === null || Number(match[2]) > 0x7fff_ffff || !z.uuidv4().safeParse(match[3]).success) throw new Error("diagnostic-stage-name-invalid");
  return { ...inspectStoredFile(admission, path, match[1], purpose), retention: match[4] };
}

type FileIdentity = Pick<ReturnType<typeof inspectOwnedStoredFile>, "device" | "inode" | "storedDigest">;

function assertSameFile(current: FileIdentity, captured: FileIdentity) {
  if (current.device !== captured.device || current.inode !== captured.inode || current.storedDigest !== captured.storedDigest) {
    throw new Error("diagnostic-stage-custody-changed");
  }
}

export function assertDiagnosticPublication(admission: RuntimeAdmission, final: ReturnType<typeof inspectStoredFile>, sync = false) {
  const current = inspectStoredFile(admission, final.path, final.ref.sha256, sync ? "sync" : "reclaim");
  if (current.device !== final.device || current.inode !== final.inode || current.storedDigest !== final.storedDigest) throw new Error("diagnostic-final-custody-changed");
  if (sync) syncArtifactDirectory(admission.artifactRoot);
}

export function assertDiagnosticStage(admission: RuntimeAdmission, captured: ReturnType<typeof inspectDiagnosticStage>): void {
  admission.assertReadable();
  assertSameFile(inspectDiagnosticStage(admission, captured.path, "stage"), captured);
}

type Stage = ReturnType<typeof inspectDiagnosticStage>;
type Publication = ReturnType<typeof inspectStoredFile>;

function assertLinks(file: Publication, expected: number) {
  const status = fileStatus(file.path);
  if (!status.isFile() || status.dev !== file.device || status.ino !== file.inode || privateFileNumber(status.nlink) !== expected
    || privatePathRejects(file.path, status, "group-write")) throw new Error("diagnostic-stage-custody-changed");
}

export function diagnosticGroup(admission: RuntimeAdmission, siblings: Stage[],
  referenced: (ref: ArtifactRef, stages: readonly ArtifactRef[]) => boolean | "unresolved") {
  const digest = siblings[0].ref.sha256;
  const path = join(admission.artifactRoot, `${digest}.artifact`);
  let final: Publication | undefined;
  try { final = inspectStoredFile(admission, path, digest, "reclaim"); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const retained = referenced(final?.ref ?? siblings[0].ref, siblings.map(stage => stage.ref));
  const protect = retained === "unresolved" || (retained ? final === undefined : siblings.some(stage => stage.retention === "pinned"));
  const owner = siblings.find(stage => final !== undefined && stage.device === final.device && stage.inode === final.inode && stage.storedDigest === final.storedDigest);
  if (!protect && !retained && final !== undefined && (owner === undefined || siblings.length !== 1)) {
    throw new Error("diagnostic-stage-shared-publication-unresolved");
  }
  return { siblings, final, path, owner, retained, protect };
}

export function removeDiagnosticGroup(admission: RuntimeAdmission, group: ReturnType<typeof diagnosticGroup>, assertOwner: () => void) {
  const { siblings, final, path, owner, retained, protect } = group;
  if (protect) return 0;
  if (final !== undefined && !retained && owner !== undefined) {
    assertOwner();
    assertDiagnosticStage(admission, owner);
    assertDiagnosticPublication(admission, final);
    assertLinks(owner, 2);
    assertLinks(final, 2);
    unlinkSync(path);
    syncArtifactDirectory(admission.artifactRoot);
  }
  let linked = owner !== undefined;
  for (const stage of siblings) {
    assertOwner();
    assertDiagnosticStage(admission, stage);
    if (final !== undefined && retained) {
      assertDiagnosticPublication(admission, final);
      assertLinks(final, linked ? 2 : 1);
    } else if (fileStatus(path, true) !== undefined) throw new Error("diagnostic-stage-publication-changed");
    assertLinks(stage, retained && stage === owner ? 2 : 1);
    unlinkSync(stage.path);
    syncArtifactDirectory(admission.artifactRoot);
    if (stage === owner) linked = false;
  }
  return siblings.length;
}

export async function stageDiagnostic(admission: RuntimeAdmission, options: ContentAddressedArtifactWriterOptions,
  { source, metadataInput, retention, finish }: { source: Uint8Array; metadataInput: ArtifactPutMetadata; retention: "ordinary" | "pinned"; finish: () => void }): Promise<StagedDiagnosticArtifact> {
  admission.assertWritable();
  const metadata = ArtifactPutMetadataSchema.parse(metadataInput);
  const retainedClass = z.enum(["ordinary", "pinned"]).parse(retention);
  if (!(source instanceof Uint8Array)) throw new Error("diagnostic-stage-source-not-bytes");
  const bytes = Uint8Array.from(source);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const root = await initializeArtifactRoot(admission);
  const ref = ArtifactRefSchema.parse({ id: randomUUID(), sha256: digest, bytes: bytes.byteLength, mediaType: metadata.mediaType });
  const path = join(root, `${digest}.${process.pid}.${randomUUID()}.${retainedClass}.diagnostic.tmp`);
  const stored = JSON.stringify(StoredArtifactSchema.parse({ ref, payloadBase64: Buffer.from(bytes).toString("base64") }));
  const tempPath = join(root, `${digest}.${process.pid}.${randomUUID()}.tmp`);
  await prepareStage(admission, options, { root, path, tempPath, stored });
  const captured = inspectDiagnosticStage(admission, path, "stage");
  return stagedArtifact(admission, options, { root, path, digest, captured, metadata, ref, finish });
}

async function prepareStage(admission: RuntimeAdmission, options: ContentAddressedArtifactWriterOptions,
  { root, path, tempPath, stored }: { root: string; path: string; tempPath: string; stored: string }) {
  admission.assertWritable();
  const handle = await open(tempPath, "wx", 0o600);
  let identity: Awaited<ReturnType<typeof asyncDescriptorStatus>> | undefined;
  let linked = false;
  try {
    try {
      identity = await asyncDescriptorStatus(handle);
      admission.assertWritable();
      await handle.writeFile(stored, "utf8");
      admission.assertWritable();
      options.injectFault?.("temp-written");
      admission.assertWritable();
      await handle.sync();
      admission.assertWritable();
      options.injectFault?.("temp-synced");
    } finally { await handle.close(); }
    admission.assertWritable();
    await link(tempPath, path);
    linked = true;
    admission.assertWritable();
    await syncDirectory(root);
    admission.assertWritable();
  } catch (error) {
    try {
      cleanFailedStage({ tempPath, path, root, linked }, identity, error);
    } catch (cleanup) { throw new AggregateError([error, cleanup], "diagnostic-stage-preparation-failed", { cause: cleanup }); }
    throw error;
  }
  const current = fileStatus(tempPath);
  if (!current.isFile() || current.isSymbolicLink() || identity === undefined || current.dev !== identity.dev || current.ino !== identity.ino) throw new Error("diagnostic-preparation-custody-changed");
  unlinkSync(tempPath);
  syncArtifactDirectory(root);
  admission.assertWritable();
}

function stagedArtifact(admission: RuntimeAdmission, options: ContentAddressedArtifactWriterOptions,
  { root, path, digest, captured, metadata, ref, finish }: { root: string; path: string; digest: string; finish: () => void;
    captured: ReturnType<typeof inspectDiagnosticStage>; metadata: ArtifactPutMetadata; ref: ArtifactRef }): StagedDiagnosticArtifact {
  const finalPath = join(root, `${digest}.artifact`);
  let published: FileIdentity | undefined;
  let disposed = false;
  return Object.freeze({ ref,
    get published() { return published !== undefined; },
    publish() {
      if (disposed) throw new Error("diagnostic-stage-disposed");
      admission.assertWritable();
      assertDiagnosticStage(admission, captured);
      let result = ref;
      try {
        linkSync(path, finalPath);
        published = captured;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        const winner = inspectStoredFile(admission, finalPath, digest);
        assertMatchingMediaType(winner, metadata);
        result = winner.ref;
        published = { device: winner.device, inode: winner.inode, storedDigest: winner.storedDigest };
      }
      try {
        options.injectFault?.("published");
        syncArtifactDirectory(root);
        options.injectFault?.("directory-synced");
        return result;
      } catch (error) {
        finish();
        throw error;
      }
    },
    release: finish,
    dispose() {
      if (disposed) return;
      try {
        admission.assertLive();
        assertSameFile(inspectOwnedStoredFile(path, digest), captured);
        if (published !== undefined) assertSameFile(inspectOwnedStoredFile(finalPath, digest, "publish"), published);
        unlinkSync(path);
        syncArtifactDirectory(root);
        disposed = true;
      } finally { finish(); }
    },
  });
}

function cleanFailedStage({ tempPath, path, root, linked }: { tempPath: string; path: string; root: string; linked: boolean },
  identity: Awaited<ReturnType<typeof asyncDescriptorStatus>> | undefined, error: unknown) {
  const current = fileStatus(tempPath);
  if (!current.isFile() || current.isSymbolicLink() || identity === undefined || current.dev !== identity.dev || current.ino !== identity.ino) throw new Error("diagnostic-preparation-custody-changed", { cause: error });
  if (linked) {
    const stage = fileStatus(path);
    if (!stage.isFile() || stage.isSymbolicLink() || stage.dev !== identity.dev || stage.ino !== identity.ino) throw new Error("diagnostic-preparation-custody-changed", { cause: error });
    unlinkSync(path);
  }
  unlinkSync(tempPath);
  syncArtifactDirectory(root);
}
