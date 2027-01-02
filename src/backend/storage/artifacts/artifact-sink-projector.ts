import { asyncFileStatus, asyncDescriptorStatus, privateFileNumber } from "../file-identity.js";
import { mkdir, open, realpath, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import type { ArtifactOutboxStorageRecord } from "../sqlite/storage-records.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { AuthorityRepositories } from "../sqlite/authority-repositories.js";
import { ArtifactSinkConflictError, isCrmArchive, type ArtifactSink, type ArtifactSinkProjectionRequest, type NamedOutputClaimCheck } from "./artifact-sink.js";


export class ArtifactSinkBusyError extends Error {
  constructor(sinkId: string, lockPath: string) {
    super(`sink ${sinkId} is held by another projector (lock ${lockPath}); refusing to project concurrently`);
    this.name = "ArtifactSinkBusyError";
  }
}

type ClaimReader = { readonly runs: Pick<AuthorityRepositories["runs"], "get"> };

export interface ArtifactSinkProjectorOptions {
  readonly authority: Readonly<{
    artifactOutbox: Pick<AuthorityRepositories["artifactOutbox"], "get" | "listPending" | "markProjected">;
    artifactSinkHeads: Pick<AuthorityRepositories["artifactSinkHeads"], "get" | "record">;
    generatedArtifacts: Pick<AuthorityRepositories["generatedArtifacts"], "get" | "publication">;
  }>;
  readonly withAuthorityTransaction: <Result>(work: (repositories: ClaimReader) => Result) => Result;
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

const withSinkLock = async <Result>(options: ArtifactSinkProjectorOptions, row: ArtifactOutboxStorageRecord, sink: ArtifactSink,
  work: (lockPath: string, assertCurrent: () => Promise<void>) => Promise<Result>): Promise<Result> => {
  options.assertCurrent?.(); await mkdir(options.lockDir, { recursive: true }); options.assertCurrent?.();
  const lockPath = await sink.writerLockPath(row), directory = dirname(lockPath), parent = await asyncFileStatus(directory);
  const { handle, identity } = await openSinkLock(row, lockPath);
  const assertCurrent = () => { options.assertCurrent?.(); };
  const assertLock = async () => {
    assertCurrent(); const current = await asyncFileStatus(lockPath), currentParent = await asyncFileStatus(directory);
    if (current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino || privateFileNumber(current.nlink) !== 1
      || currentParent.dev !== parent.dev || currentParent.ino !== parent.ino || await realpath(directory) !== directory) throw new Error("artifact-sink-lock-custody-changed");
    assertCurrent();
  };
  let result: { value: Result } | undefined, primary: { error: unknown } | undefined;
  try {
    await handle.writeFile(`${String(process.pid)}\n${options.clock.now().toISOString()}\n`); await assertLock();
    result = { value: await work(lockPath, assertLock) }; await assertLock();
  } catch (error) { primary = { error }; }
  if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) throw retainAuthoritySourceClosure([primary.error], { directory: { handle, lockPath } });
  try { await handle.close(); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { directory: { handle, lockPath } }); }
  try { await assertLock(); await unlink(lockPath); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { directory: { lockPath } }); }
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new Error("artifact-sink-result-missing");
  return result.value;
};

type ProjectionSettlement = {
  settle: (() => void) | undefined;
  assertClaim: ((repositories: ClaimReader) => undefined) | undefined;
};

function settleProjected(options: ArtifactSinkProjectorOptions, { settle, assertClaim }: ProjectionSettlement) {
  if (settle === undefined) return;
  options.withAuthorityTransaction(repositories => {
    assertClaim?.(repositories);
    settle();
  });
}

function pendingProjection(options: ArtifactSinkProjectorOptions, row: ArtifactOutboxStorageRecord, settlement: ProjectionSettlement) {
  const current = options.authority.artifactOutbox.get(row.outboxId);
  if (current === undefined) throw new Error("generated-artifact-update-disappeared");
  if (current.state === "projected") {
    settleProjected(options, settlement);
    return false;
  }
  const first = options.authority.artifactOutbox.listPending().find((pending) => pending.sinkId === row.sinkId);
  if (first?.outboxId !== row.outboxId) throw new Error("generated-artifact-out-of-order");
  return true;
}

function guardedPublication(options: ArtifactSinkProjectorOptions,
  identity: { sinkId: string; updateId: string; expectedGeneration: number }, assertClaim: ProjectionSettlement["assertClaim"]) {
  const publication = options.authority.generatedArtifacts.publication;
  const assertPrepared: ArtifactSinkProjectionRequest["assertPrepared"] = artifact => publication.assertPrepared({ ...identity, artifact });
  const publishPreparedFile: ArtifactSinkProjectionRequest["publishPreparedFile"] = assertClaim === undefined ? undefined
    : (artifact, linkFile) => options.withAuthorityTransaction(repositories => {
      assertClaim(repositories);
      assertPrepared(artifact);
      return linkFile();
    });
  const prepare: ArtifactSinkProjectionRequest["prepare"] = artifact => {
    if (assertClaim === undefined) publication.prepare({ ...identity, artifact });
    else options.withAuthorityTransaction(repositories => {
      assertClaim(repositories);
      publication.prepare({ ...identity, artifact });
    });
  };
  return { prepare, assertPrepared, publishPreparedFile };
}

async function projectLocked(options: ArtifactSinkProjectorOptions, row: ArtifactOutboxStorageRecord, sink: ArtifactSink,
  { lockPath, assertCurrent, settle, assertClaim }: ProjectionSettlement & Pick<ArtifactSinkProjectionRequest, "lockPath" | "assertCurrent">) {
  if (!pendingProjection(options, row, { settle, assertClaim })) return false;
  if (assertClaim !== undefined) options.withAuthorityTransaction(assertClaim);
  const head = options.authority.artifactSinkHeads.get(row.sinkId);
  const identity = { sinkId: row.sinkId, updateId: row.outboxId, expectedGeneration: head?.generation ?? 0 };
  const publication = options.authority.generatedArtifacts.publication;
  publication.assertAvailable(identity);
  const publicationTools = guardedPublication(options, identity, assertClaim);
  try {
    let prepared = false;
    const version = options.authority.generatedArtifacts.get(`sink:${row.sinkId}`)?.versions.at(-1);
    const previousArtifact = version?.state === "verified" ? version.artifact : undefined;
    const { contentSha256, artifact } = await sink.project({ row, head, previousArtifact, lockPath, assertCurrent, prepare: (artifact) => {
      publicationTools.prepare(artifact);
      prepared = true;
    }, assertPrepared: publicationTools.assertPrepared,
    ...(publicationTools.publishPreparedFile === undefined ? {} : { publishPreparedFile: publicationTools.publishPreparedFile }) });
    if (!prepared) throw new Error("generated-artifact-publication-not-prepared");
    options.fault?.("before-settlement");
    const projectedAt = options.clock.now().toISOString();
    options.withAuthorityTransaction(repositories => {
      assertClaim?.(repositories);
      if (assertClaim !== undefined) publicationTools.assertPrepared(artifact);
      options.authority.artifactSinkHeads.record({
        sinkId: row.sinkId,
        contentSha256, artifact, expectedGeneration: head?.generation ?? 0,
        lastOutboxId: row.outboxId,
        projectedAt,
      });
      options.fault?.("after-head");
      options.authority.artifactOutbox.markProjected({ outboxId: row.outboxId, projectedAt });
      options.fault?.("after-ack");
      assertClaim?.(repositories);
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
    async projectOutbox(outboxIds: readonly string[], settleBatch?: () => void, assertNamedClaim?: NamedOutputClaimCheck) {
      let projected = 0;
      for (const [index, outboxId] of outboxIds.entries()) {
        const settle = index === outboxIds.length - 1 ? settleBatch : undefined;
        const row = options.authority.artifactOutbox.get(outboxId);
        if (row === undefined) {
          throw new Error(`artifact outbox row ${outboxId} does not exist; nothing to project`);
        }
        const assertClaim: ProjectionSettlement["assertClaim"] = isCrmArchive(row) ? ({ runs }) => {
          options.assertCurrent?.();
          if (assertNamedClaim === undefined) throw new Error("named-file-output-publication-guard-unavailable");
          return assertNamedClaim(row.sourceRunId, runs.get(row.sourceRunId));
        } : undefined;
        if (row.state === "projected") {
          settleProjected(options, { settle, assertClaim });
          continue;
        }
        const sink = row.sinkId === `documents-file-${row.sourceRunId}` ? options.sinks["documents-file"] : options.sinks[row.sinkId];
        if (sink === undefined) {
          throw new Error(
            `no ${row.sinkId} sink is composed; a blocking projection cannot proceed without its sink`,
          );
        }
        if (assertClaim !== undefined) options.withAuthorityTransaction(assertClaim);
        const settled = await withSinkLock(options, row, sink, (lockPath, assertCurrent) =>
          projectLocked(options, row, sink, { lockPath, assertCurrent, settle, assertClaim }));
        if (settled) projected += 1;
      }
      return Object.freeze({ projected });
    },
  });
}
