import { asyncFileStatus, asyncDescriptorStatus, privateFileNumber } from "../file-identity.js";
import { createHash } from "node:crypto";
import { constants, linkSync } from "node:fs";
import { link, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { ArtifactCollectionManifestSchema, NamedArtifactOutputSchema, type ArtifactRef } from "../../../models/artifacts/artifacts.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { ContentAddressedArtifactWriter } from "../../../workflow-kit/artifacts.js";
import type { ArtifactOutboxStorageRecord } from "../sqlite/storage-records.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { ArtifactSinkConflictError, crmArchiveManifest, isCrmArchive, type ArtifactSink, type ArtifactSinkProjectionRequest } from "./artifact-sink.js";

export type NamedFilePublicationPoint = "staged" | "prepared" | "published" | "directory-synced";

async function optionalStat(path: string) {
  try { return await asyncFileStatus(path); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function verifiedBytes(artifacts: ContentAddressedArtifactWriter, artifact: ArtifactRef, request: ArtifactSinkProjectionRequest) {
  const chunks: Buffer[] = []; let length = 0;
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
    async writerLockPath(row: ArtifactOutboxStorageRecord) { return (await destination(options, row)).lockPath; },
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
      const artifact = target.scoped === undefined ? target.output.artifact
        : await options.artifacts.put(Buffer.from(canonicalJsonStringify(target.scoped)), { mediaType: target.output.artifact.mediaType });
      const publish = crmPublication(request, artifact);
      const staged = await stageFiles({ options, target, request, custody }, manifest);
      request.prepare(artifact);
      await options.fault?.("prepared");
      await assertParents(true);
      request.assertPrepared(artifact);
      for (const file of staged) {
        await assertParents(false);
        await assertStage(file);
        request.assertPrepared(artifact);
        await linkStage(file, conflict, publish);
        await options.fault?.("published"); await assertParents(false);
      }
      await syncParents(orderedParents);
      await options.fault?.("directory-synced"); await assertParents(false);
      await verifyPublished(staged, conflict);
      return { contentSha256: artifact.sha256, artifact };
    },
  });
}

async function destination(options: NamedOptions, row: ArtifactOutboxStorageRecord) {
  if (row.sinkId !== `documents-file-${row.sourceRunId}`) throw new Error("named-file-output-run-mismatch");
  const output = NamedArtifactOutputSchema.parse(row.payload.value), directory = options.documentsDirectory(row);
  if (!isAbsolute(directory) || resolve(directory) !== directory) throw new Error("named-file-output-directory-invalid");
  const canonical = await documentsRoot(directory);
  const name = "fileName" in output ? output.fileName : "collection";
  const scoped = isCrmArchive(row) && "files" in output ? crmArchiveManifest(row.sourceRunId, output) : undefined;
  const files = scoped?.files ?? ("files" in output ? output.files : [{ relativePath: output.fileName, artifact: output.artifact }]);
  return { output, scoped, directory: canonical, lockPath: join(canonical, `.${name}.relay-output.lock`),
    files: files.map(file => ({ ...file, path: join(canonical, file.relativePath) })) };
}

async function documentsRoot(directory: string) {
  const configured = await optionalStat(directory);
  if (configured !== undefined && !configured.isDirectory()) throw new Error("named-file-output-directory-custody-changed");
  if (configured === undefined) await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  const parent = await realpath(dirname(directory));
  const candidate = join(parent, basename(directory));
  const current = await optionalStat(candidate);
  if (current === undefined) await mkdir(candidate, { mode: 0o700, recursive: true });
  const canonical = await realpath(candidate);
  const status = await asyncFileStatus(candidate), selected = await asyncFileStatus(directory);
  if (!status.isDirectory() || !selected.isDirectory() || await realpath(directory) !== canonical
    || status.dev !== selected.dev || status.ino !== selected.ino
    || configured !== undefined && (status.dev !== configured.dev || status.ino !== configured.ino)) {
    throw new Error("named-file-output-directory-custody-changed");
  }
  return canonical;
}

type Destination = Awaited<ReturnType<typeof destination>>;
type StagedFile = Destination["files"][number] & { stage: string; identity: { dev: number | bigint; ino: number | bigint } };

function parentCustody(target: Destination, request: ArtifactSinkProjectionRequest) {
  const parents = new Set([target.directory]);
  for (const file of target.files) {
    let parent = dirname(file.path);
    while (parent !== target.directory) { parents.add(parent); parent = dirname(parent); }
  }
  const orderedParents = [...parents].sort((a, b) => a.length - b.length);
  const identities = new Map<string, { dev: number | bigint; ino: number | bigint }>();
  const assertParent = async (path: string, create: boolean) => {
    let current = await optionalStat(path);
    const previous = identities.get(path);
    if (current === undefined && previous !== undefined) throw new Error("named-file-output-directory-custody-changed");
    if (current === undefined && create) { await mkdir(path, { mode: 0o700 }); current = await asyncFileStatus(path); }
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
  return { orderedParents, assertParents, assertParent };
}

const assertStageIdentity = async (file: StagedFile, links = 1) => {
  const current = await asyncFileStatus(file.stage);
  if (!current.isFile() || current.isSymbolicLink() || current.dev !== file.identity.dev || current.ino !== file.identity.ino
    || privateFileNumber(current.nlink) !== links) throw new Error("named-file-output-staged-bytes-changed");
};
const assertStage = async (file: StagedFile) => {
  await assertStageIdentity(file);
  if (!(await matchesArtifact(file.stage, file.artifact))) throw new Error("named-file-output-staged-bytes-changed");
};

async function stageFiles({ options, target, request, custody }: {
  options: NamedOptions; target: Destination; request: ArtifactSinkProjectionRequest; custody: ReturnType<typeof parentCustody>;
}, manifest: Buffer) {
  const { assertParents, assertParent } = custody;
  const staged: StagedFile[] = [];
  try {
    for (const [index, file] of target.files.entries()) {
      const bytes = "fileName" in target.output ? manifest : await verifiedBytes(options.artifacts, file.artifact, request);
      const stage = join(target.directory, `.relay-${request.row.outboxId}-${String(index)}.tmp`);
      await assertParents(false);
      const handle = await open(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      let primary: { error: unknown } | undefined;
      let identity;
      try { identity = await asyncDescriptorStatus(handle); await handle.writeFile(bytes); await handle.sync(); }
      catch (error) { primary = { error }; }
      try { await handle.close(); }
      catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { directory: { handle, stage } }); }
      if (identity !== undefined) staged.push({ ...file, stage, identity });
      if (primary !== undefined) throw primary.error;
      if (identity === undefined) throw new Error("named-file-output-stage-identity-unavailable");
    }
    await options.fault?.("staged"); await assertParents(false);
    for (const file of staged) await assertStage(file);
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    try {
      for (const file of staged) {
        await request.assertCurrent();
        await assertParent(target.directory, false);
        await assertStageIdentity(file);
        await unlink(file.stage);
      }
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], `${String(error)} (named-file-output-stage-cleanup-failed)`, { cause: cleanup });
    }
    throw error;
  }
  return staged;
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
      || !(await matchesArtifact(file.path, file.artifact))) throw conflict();
    await assertStageIdentity(file, 2);
    await unlink(file.stage);
  }
}

function crmPublication(request: ArtifactSinkProjectionRequest, artifact: ArtifactRef) {
  if (!isCrmArchive(request.row)) return undefined;
  const publish = request.publishPreparedFile;
  if (publish === undefined) throw new Error("named-file-output-publication-guard-unavailable");
  return (linkFile: () => undefined) => publish(artifact, linkFile);
}

async function linkStage(file: StagedFile, conflict: () => ArtifactSinkConflictError, publish: ReturnType<typeof crmPublication>) {
  try {
    if (publish === undefined) await link(file.stage, file.path);
    else publish(() => { linkSync(file.stage, file.path); });
  }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw conflict();
    throw error;
  }
}
