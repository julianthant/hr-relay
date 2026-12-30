import { asyncFileStatus, asyncDescriptorStatus, privateFileNumber, sameDirectory } from "../file-identity.js";
import { readPrivateFile } from "../configuration/credential-safe-file.js";
import { mkdir, open, realpath, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import type { ArtifactOutboxStorageRecord } from "../sqlite/storage-records.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { AuthorityRepositories } from "../sqlite/authority-repositories.js";
import { assertCrmLockAvailable, isCrmArchive, releaseCrmArchiveLock } from "./crm-archive-stages.js";
import { ArtifactSinkConflictError, type ArtifactSink, type ArtifactSinkProjectionRequest } from "./artifact-sink.js";


export class ArtifactSinkBusyError extends Error {
  constructor(sinkId: string, lockPath: string) {
    super(`sink ${sinkId} is held by another projector (lock ${lockPath}); refusing to project concurrently`);
    this.name = "ArtifactSinkBusyError";
  }
}

export interface ArtifactSinkProjectorOptions {
  readonly authority: Readonly<{
    artifactOutbox: Pick<AuthorityRepositories["artifactOutbox"], "get" | "listPending" | "markProjected">;
    artifactSinkHeads: Pick<AuthorityRepositories["artifactSinkHeads"], "get" | "record">;
    generatedArtifacts: Pick<AuthorityRepositories["generatedArtifacts"], "get" | "publication">;
  }>;
  readonly withAuthorityTransaction: <Result>(work: () => Result) => Result;
  readonly sinks: Readonly<Partial<Record<string, ArtifactSink>>>;
  readonly lockDir: string;
  readonly clock: Clock;
  readonly assertCurrent?: () => void;
  readonly fault?: (point: "before-settlement" | "after-head" | "after-ack") => void;
}

async function openSinkLock(row: ArtifactOutboxStorageRecord, lockPath: string) {
  let handle;
  try { handle = await open(lockPath, "wx", 0o600); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new ArtifactSinkBusyError(row.sinkId, lockPath);
    throw error;
  }
  let identity;
  try { identity = await asyncDescriptorStatus(handle); }
  catch (error) {
    try { await handle.close(); }
    catch (close) { throw retainAuthoritySourceClosure([error, close], { directory: { handle, lockPath } }); }
    throw error;
  }
  return { handle, identity };
}

function assertOwnerRecord(lockPath: string, identity: { dev: number | bigint; ino: number | bigint }, bytes: Buffer) {
  const owner = readPrivateFile(lockPath, { label: "lock", maxBytes: bytes.length });
  if (!owner?.bytes.equals(bytes) || !sameDirectory(owner.identity, { device: identity.dev, inode: identity.ino })) {
    throw new Error("artifact-sink-lock-custody-changed");
  }
}

const withSinkLock = async <Result>(options: ArtifactSinkProjectorOptions, row: ArtifactOutboxStorageRecord, sink: ArtifactSink,
  work: (lock: Pick<ArtifactSinkProjectionRequest, "lockPath" | "assertCurrent" | "recordStage">) => Promise<Result>): Promise<Result> => {
  const assertCurrent = () => { options.assertCurrent?.(); };
  assertCurrent();
  await mkdir(options.lockDir, { recursive: true });
  assertCurrent();
  const lockPath = await sink.writerLockPath(row), directory = dirname(lockPath), parent = await asyncFileStatus(directory);
  const { handle, identity } = await openSinkLock(row, lockPath);
  const crm = isCrmArchive(row);
  let record = "";
  const assertLock = async () => {
    assertCurrent();
    const current = await asyncFileStatus(lockPath), currentParent = await asyncFileStatus(directory);
    if (current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino || privateFileNumber(current.nlink) !== 1
      || currentParent.dev !== parent.dev || currentParent.ino !== parent.ino || await realpath(directory) !== directory) throw new Error("artifact-sink-lock-custody-changed");
    if (crm) assertOwnerRecord(lockPath, identity, Buffer.from(record));
    assertCurrent();
  };
  const writeRecord = async (entry: string) => {
    await handle.writeFile(entry);
    record += entry;
  };
  let result: { value: Result } | undefined, primary: { error: unknown } | undefined;
  try {
    if (crm) assertCrmLockAvailable(lockPath);
    const recordStage = async ({ dev, ino }: { dev: number | bigint; ino: number | bigint }) => {
      await assertLock();
      await writeRecord(`${String(dev)}:${String(ino)}\n`);
      await handle.sync();
      await assertLock();
    };
    await writeRecord(`${String(process.pid)}\n${options.clock.now().toISOString()}\n${crm ? row.outboxId + "\n" : ""}`);
    await assertLock();
    result = { value: await work({ lockPath, assertCurrent: assertLock, ...(crm ? { recordStage } : {}) }) };
    await assertLock();
  } catch (error) { primary = { error }; }
  if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) throw retainAuthoritySourceClosure([primary.error], { directory: { handle, lockPath } });
  try { await handle.close(); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { directory: { handle, lockPath } }); }
  try {
    await assertLock();
    if (crm) releaseCrmArchiveLock(lockPath, identity, Buffer.from(record), row.outboxId);
    else await unlink(lockPath);
  }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { directory: { lockPath } }); }
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new Error("artifact-sink-result-missing");
  return result.value;
};

function pendingProjection(options: ArtifactSinkProjectorOptions, row: ArtifactOutboxStorageRecord, outboxId: string, settle: (() => void) | undefined) {
  const current = options.authority.artifactOutbox.get(outboxId);
  if (current === undefined) throw new Error("generated-artifact-update-disappeared");
  if (current.state === "projected") {
    if (settle !== undefined) options.withAuthorityTransaction(settle);
    return false;
  }
  const first = options.authority.artifactOutbox.listPending().find((pending) => pending.sinkId === row.sinkId);
  if (first?.outboxId !== row.outboxId) throw new Error("generated-artifact-out-of-order");
  return true;
}

async function projectLocked(options: ArtifactSinkProjectorOptions, row: ArtifactOutboxStorageRecord, sink: ArtifactSink,
  { lock, settle, outboxId }: { lock: Pick<ArtifactSinkProjectionRequest, "lockPath" | "assertCurrent" | "recordStage">; settle: (() => void) | undefined; outboxId: string }) {
  if (!pendingProjection(options, row, outboxId, settle)) return false;
  const head = options.authority.artifactSinkHeads.get(row.sinkId);
  const identity = { sinkId: row.sinkId, updateId: row.outboxId, expectedGeneration: head?.generation ?? 0 };
  const publication = options.authority.generatedArtifacts.publication;
  publication.assertAvailable(identity);
  try {
    let prepared = false;
    const version = options.authority.generatedArtifacts.get(`sink:${row.sinkId}`)?.versions.at(-1);
    const previousArtifact = version?.state === "verified" ? version.artifact : undefined;
    const { contentSha256, artifact } = await sink.project({ row, head, previousArtifact, ...lock, prepare: (artifact) => {
      publication.prepare({ ...identity, artifact });
      prepared = true;
    }, assertPrepared: artifact => publication.assertPrepared({ ...identity, artifact }) });
    if (!prepared) throw new Error("generated-artifact-publication-not-prepared");
    options.fault?.("before-settlement");
    const projectedAt = options.clock.now().toISOString();
    options.withAuthorityTransaction(() => {
      options.authority.artifactSinkHeads.record({
        sinkId: row.sinkId,
        contentSha256, artifact, expectedGeneration: head?.generation ?? 0,
        lastOutboxId: row.outboxId,
        projectedAt,
      });
      options.fault?.("after-head");
      options.authority.artifactOutbox.markProjected({ outboxId: row.outboxId, projectedAt });
      options.fault?.("after-ack");
      settle?.();
    });
    return true;
  } catch (error) {
    publication.fail({ ...identity, state: error instanceof ArtifactSinkConflictError ? "conflict" : "failed" });
    throw error;
  }
}

export function createArtifactSinkProjector(options: ArtifactSinkProjectorOptions) {
  return Object.freeze({
    async projectOutbox(outboxIds: readonly string[], settleBatch?: () => void) {
      let projected = 0;
      for (const [index, outboxId] of outboxIds.entries()) {
        const settle = index === outboxIds.length - 1 ? settleBatch : undefined;
        const row = options.authority.artifactOutbox.get(outboxId);
        if (row === undefined) {
          throw new Error(`artifact outbox row ${outboxId} does not exist; nothing to project`);
        }
        if (row.state === "projected") {
          if (settle !== undefined) options.withAuthorityTransaction(settle);
          continue;
        }
        const sink = row.sinkId === `documents-file-${row.sourceRunId}` ? options.sinks["documents-file"] : options.sinks[row.sinkId];
        if (sink === undefined) {
          throw new Error(
            `no ${row.sinkId} sink is composed; a blocking projection cannot proceed without its sink`,
          );
        }
        const settled = await withSinkLock(options, row, sink, lock =>
          projectLocked(options, row, sink, { lock, settle, outboxId }));
        if (settled) projected += 1;
      }
      return Object.freeze({ projected });
    },
  });
}
