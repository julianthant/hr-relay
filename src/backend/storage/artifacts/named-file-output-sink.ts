import { primaryFirstAggregate } from "./verified-artifact-io.js";
import { assertNoSymlinkComponents } from "../admission/process-root.js";
import { crmArchiveLock, reclaimCrmArchiveStages } from "./crm-archive-stages.js";
import { asyncFileStatus, asyncDescriptorStatus, privateFileNumber } from "../file-identity.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, mkdtemp, open, readFile, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ArtifactCollectionManifestSchema, NamedArtifactOutputSchema, type ArtifactRef } from "../../../models/artifacts/artifacts.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { ContentAddressedArtifactWriter } from "../../../workflow-kit/artifacts.js";
import type { ArtifactOutboxStorageRecord } from "../sqlite/storage-records.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { ArtifactSinkConflictError, type ArtifactSink, type ArtifactSinkProjectionRequest } from "./artifact-sink.js";

export type NamedFilePublicationPoint = "staged" | "prepared" | "published" | "directory-synced";

async function optionalStat(path: string) {
  try { return await asyncFileStatus(path); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function verifiedBytes(artifacts: ContentAddressedArtifactWriter, artifact: ArtifactRef, request: ArtifactSinkProjectionRequest) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of await artifacts.open(artifact)) {
    await request.assertCurrent();
    if (!(chunk instanceof Uint8Array)) throw new Error("named-file-output-non-byte-artifact");
    length += chunk.byteLength;
    if (length > artifact.bytes) throw new Error("named-file-output-artifact-size-mismatch");
    chunks.push(Buffer.from(chunk));
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.byteLength !== artifact.bytes || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) throw new Error("named-file-output-artifact-mismatch");
  return bytes;
}

async function matchesArtifact(path: string, artifact: ArtifactRef): Promise<boolean> {
  const bytes = await readFile(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  return bytes.byteLength === artifact.bytes && createHash("sha256").update(bytes).digest("hex") === artifact.sha256;
}

type NamedOptions = Readonly<{
  artifacts: ContentAddressedArtifactWriter;
  documentsDirectory(row: ArtifactOutboxStorageRecord): string;
  fault?: (point: NamedFilePublicationPoint) => void | Promise<void>;
}>;

export function createNamedFileOutputSink(options: NamedOptions): ArtifactSink {
  return Object.freeze({
    sinkId: "documents-file",
    async writerLockPath(row: ArtifactOutboxStorageRecord) {
      const target = await destination(options, row);
      reclaimCrmArchiveStages(target.directory, row);
      return target.lockPath;
    },
    async project(request: ArtifactSinkProjectionRequest) {
      await request.assertCurrent();
      const target = await destination(options, request.row);
      if (request.lockPath !== target.lockPath) throw new Error("named-file-output-directory-changed");
      const conflict = () => new ArtifactSinkConflictError({ sinkId: request.row.sinkId, message: "named-file-output-destination-collision" });
      if (request.head !== undefined) throw conflict();
      const custody = parentCustody(target, request);
      const { assertParents, orderedParents } = custody;
      await assertParents(false);
      for (const file of target.files) if (await optionalStat(file.path) !== undefined) throw conflict();
      const manifest = await verifiedBytes(options.artifacts, target.output.artifact, request);
      if ("files" in target.output && !manifest.equals(Buffer.from(canonicalJsonStringify(ArtifactCollectionManifestSchema.parse({ files: target.output.files }))))) {
        throw new Error("named-file-output-collection-manifest-mismatch");
      }
      const staged = await stageFiles({ options, target, request, custody }, manifest);
      try {
        request.prepare(target.output.artifact);
        await options.fault?.("prepared");
        await assertParents(true);
        request.assertPrepared(target.output.artifact);
        for (const file of staged) {
          await assertParents(false);
          await assertStage(file);
          request.assertPrepared(target.output.artifact);
          await linkStage(file, conflict);
          await options.fault?.("published");
          await assertParents(false);
        }
        await syncParents(orderedParents);
        await options.fault?.("directory-synced");
        await assertParents(false);
        await verifyPublished(staged, conflict);
      } catch (error) {
        if (target.crm && !hasUnprovedSourceClosure(error)) await cleanFailedStages(staged, custody, error, true);
        throw error;
      }
      return { contentSha256: target.output.artifact.sha256, artifact: target.output.artifact };
    },
  });
}

async function destination(options: NamedOptions, row: ArtifactOutboxStorageRecord) {
  if (row.sinkId !== `documents-file-${row.sourceRunId}`) throw new Error("named-file-output-run-mismatch");
  const output = NamedArtifactOutputSchema.parse(row.payload.value), directory = options.documentsDirectory(row);
  if (!isAbsolute(directory) || resolve(directory) !== directory) throw new Error("named-file-output-directory-invalid");
  const crm = row.projectionId === "crm-run-archives";
  if (crm) assertNoSymlinkComponents(directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const canonical = await realpath(directory);
  if (crm && canonical !== directory) throw new Error("named-file-output-directory-custody-changed");
  const name = "fileName" in output ? output.fileName : "collection";
  const files = "files" in output ? output.files : [{ relativePath: output.fileName, artifact: output.artifact }];
  const parent = crm ? join(canonical, row.sourceRunId) : canonical;
  return { output, crm, directory: canonical, lockPath: crm ? crmArchiveLock(canonical, row) : join(canonical, `.${name}.relay-output.lock`),
    files: files.map(file => ({ ...file, path: join(parent, file.relativePath) })) };
}

type Destination = Awaited<ReturnType<typeof destination>>;
type StagedFile = Destination["files"][number] & { checkOwner?: () => Promise<void>; stage: string; identity: { dev: number | bigint; ino: number | bigint } };

function parentCustody(target: Destination, request: ArtifactSinkProjectionRequest) {
  const parents = new Set([target.directory]);
  for (const file of target.files) {
    let parent = dirname(file.path);
    while (parent !== target.directory) {
      parents.add(parent);
      parent = dirname(parent);
    }
  }
  const orderedParents = [...parents].sort((a, b) => a.length - b.length);
  const identities = new Map<string, { dev: number | bigint; ino: number | bigint }>();
  const assertParent = async (path: string, create: boolean) => {
    let current = await optionalStat(path);
    const previous = identities.get(path);
    if (current === undefined && previous !== undefined) throw new Error("named-file-output-directory-custody-changed");
    if (current === undefined && create) {
      await mkdir(path, { mode: 0o700 });
      current = await asyncFileStatus(path);
    }
    if (current === undefined) return;
    if (!current.isDirectory() || current.isSymbolicLink() || await realpath(path) !== path
      || previous !== undefined && (previous.dev !== current.dev || previous.ino !== current.ino)) throw new Error("named-file-output-directory-custody-changed");
    identities.set(path, { dev: current.dev, ino: current.ino });
  };
  const assertParents = async (create: boolean) => {
    await request.assertCurrent();
    for (const path of orderedParents) await assertParent(path, create);
    await request.assertCurrent();
  };
  let lost: { error: unknown } | undefined;
  const assertRoot = async () => {
    if (lost) throw lost.error;
    try {
      await request.assertCurrent();
      await assertParent(target.directory, false);
    } catch (error) {
      lost = { error };
      throw error;
    }
  };
  return { orderedParents, assertParents, assertRoot };
}

const assertStageIdentity = async (file: StagedFile) => {
  const current = await asyncFileStatus(file.stage);
  if (!current.isFile() || current.isSymbolicLink() || current.dev !== file.identity.dev || current.ino !== file.identity.ino
    || privateFileNumber(current.nlink) !== 1) throw new Error("named-file-output-staged-bytes-changed");
};
const assertStage = async (file: StagedFile) => {
  await assertStageIdentity(file);
  if (!(await matchesArtifact(file.stage, file.artifact))) throw new Error("named-file-output-staged-bytes-changed");
};

async function stageFiles({ options, target, request, custody }: {
  options: NamedOptions; target: Destination; request: ArtifactSinkProjectionRequest; custody: ReturnType<typeof parentCustody>;
}, manifest: Buffer) {
  const { assertParents } = custody;
  const staged: StagedFile[] = [];
  try {
    for (const [index, file] of target.files.entries()) {
      const bytes = "fileName" in target.output ? manifest : await verifiedBytes(options.artifacts, file.artifact, request);
      const stage = join(target.directory, `.relay-${request.row.outboxId}-${String(index)}.tmp`);
      await assertParents(false);
      const handle = await open(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      let primary: { error: unknown } | undefined;
      let identity;
      try {
        identity = await asyncDescriptorStatus(handle);
        await request.recordStage?.(identity);
        await handle.writeFile(bytes);
        await handle.sync();
      }
      catch (error) { primary = { error }; }
      try { await handle.close(); }
      catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { directory: { handle, stage } }); }
      if (identity !== undefined) staged.push({ ...file, stage, identity, ...(target.crm ? { checkOwner: custody.assertRoot } : {}) });
      if (primary !== undefined) throw primary.error;
      if (identity === undefined) throw new Error("named-file-output-stage-identity-unavailable");
    }
    await options.fault?.("staged");
    await assertParents(false);
    for (const file of staged) await assertStage(file);
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    await cleanFailedStages(staged, custody, error, false);
    throw error;
  }
  return staged;
}

async function failStageClaim(directory: string, error: unknown): Promise<never> {
  try { await rmdir(directory); }
  catch (cleanup) { throw primaryFirstAggregate(error, cleanup, "named-file-output-claim-cleanup-failed"); }
  throw error;
}

async function removeStage(file: StagedFile, links: number, changed: Error) {
  const directory = await mkdtemp(`${file.stage}.claim-`);
  const claimed = join(directory, "stage");
  try { await rename(file.stage, claimed); }
  catch (error) {
    return failStageClaim(directory, error);
  }
  try {
    if (file.checkOwner) {
      await file.checkOwner();
      if (await optionalStat(file.stage)) throw changed;
    }
    const current = await asyncFileStatus(claimed);
    if (!current.isFile() || current.isSymbolicLink() || current.dev !== file.identity.dev || current.ino !== file.identity.ino
      || privateFileNumber(current.nlink) !== links) throw changed;
    await unlink(claimed);
  } catch (error) {
    try {
      await link(claimed, file.stage);
      await unlink(claimed);
    } catch (restore) {
      throw primaryFirstAggregate(error, restore, "named-file-output-claim-restore-failed");
    }
    return failStageClaim(directory, error);
  }
  await rmdir(directory);
}

async function cleanFailedStages(staged: StagedFile[], custody: ReturnType<typeof parentCustody>, error: unknown, prepared: boolean) {
  const failures: unknown[] = [];
  for (const file of staged) {
    try { await custody.assertRoot(); }
    catch (failure) { failures.push(failure); break; }
    try {
      if (!prepared) {
        await assertStageIdentity(file);
        await removeStage(file, 1, new Error("named-file-output-staged-bytes-changed"));
        continue;
      }
      const current = await optionalStat(file.stage);
      if (!current) continue;
      if (![1, 2].includes(privateFileNumber(current.nlink))) throw new Error("named-file-output-link-changed");
      if (current.dev !== file.identity.dev || current.ino !== file.identity.ino || !current.isFile()) throw new Error("named-file-output-stage-owner-changed");
      await removeStage(file, privateFileNumber(current.nlink), new Error("named-file-output-stage-owner-changed"));
    } catch (failure) { failures.push(failure); }
  }
  if (failures.length) throw new AggregateError([error, ...failures], String(error), { cause: error });
}

async function syncParents(orderedParents: string[]) {
  for (const path of [...orderedParents].reverse()) {
    const directory = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let primary: { error: unknown } | undefined;
    try { await directory.sync(); }
    catch (error) { primary = { error }; }
    try { await directory.close(); }
    catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { directory: { directory, path } }); }
    if (primary !== undefined) throw primary.error;
  }
}

async function verifyPublished(staged: StagedFile[], conflict: () => ArtifactSinkConflictError) {
  for (const file of staged) {
    const published = await asyncFileStatus(file.path);
    if (!published.isFile() || published.isSymbolicLink() || published.dev !== file.identity.dev || published.ino !== file.identity.ino
      || privateFileNumber(published.nlink) !== 2 || !(await matchesArtifact(file.path, file.artifact))) throw conflict();
    const stage = await asyncFileStatus(file.stage);
    if (!stage.isFile() || stage.isSymbolicLink() || stage.dev !== published.dev || stage.ino !== published.ino
      || privateFileNumber(stage.nlink) !== 2) throw conflict();
    await removeStage(file, 2, conflict());
  }
}

async function linkStage(file: StagedFile, conflict: () => ArtifactSinkConflictError) {
  try { await link(file.stage, file.path); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw conflict();
    throw error;
  }
}
