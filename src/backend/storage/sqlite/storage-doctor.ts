import { createHash } from "node:crypto";
import { fileModified, fileChanged, fileStatus, privateFileNumber } from "../file-identity.js";
import {
existsSync,
readdirSync,
statSync,
type Stats,
type BigIntStats,
} from "node:fs";
import { basename,join,relative,resolve } from "node:path";
import { z } from "zod";
import type { CredentialStore } from "../../../models/config/credential-store.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { RunQueuedWire, SpanEventWire } from "../../../models/events/types.js";
import type { Clock } from "../../../rules/time/clock.js";
import { systemClock } from "../../../rules/time/clock.js";
import { NodeIdSchema, PositiveIntSchema } from "../../../rules/identity/ids.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import { withOperationProof } from "../configuration/credential-safe-file.js";
import { observeCredentialPresence } from "../configuration/credential-store.js";
import { hasUnprovedSourceClosure,retainAuthoritySourceClosure,retainUnprovedSourceOwners } from "../source-closure.js";
import { AuthorityDatabase } from "./authority-database.js";
import { errnoCode, fingerprintForInspectedImage, isDirectPreservedFile, readPreservedRecoveryEvidence, readTimelineAuthoritySnapshot, SafeSpanCorpusError, sameDirectoryIdentity, samePreservedFile, withNoFollowRelativeDirectory, withStateRootWorkingDirectory } from "./authority-doctor-reads.js";
import type { EarlierRunEvents } from "./authority-repositories.js";
import { verifyBackupManifestAtPath } from "./backup-service.js";
import { createReadonlyAuthoritySnapshot, isAuthoritySourceChanged, withActiveAuthorityObservation, withReadonlyAuthoritySnapshot, type AuthorityImageOwner } from "./readonly-authority-snapshot.js";
import { requireDatabaseSourcePath } from "./recovery-admission.js";
import {
ProtectedSettingsInspectionSchema,RestoreCandidateSchema,
SpanAuthorityReconciliationSchema,
StorageHealthCauseSchema,
type RestoreCandidate,
type StorageHealthCause,
} from "../../../models/storage/storage-status.js";
import {
SpanAuthorityRunRootSchema,
StorageDoctorReportSchema,
type AuthorityCopyInspection,
type SpanAuthorityReadSnapshot,type SpanAuthorityRunRoot,type StorageDoctorReport
} from "./recovery-contracts.js";
import { validateSamePersonRestoreCandidate } from "./same-person-restore-candidate.js";
import { inspectStorageRecovery,recoveryInspectionOf } from "./storage-recovery-status.js";
import { backupHealthOf } from "../../../rules/storage/backup-health.js";
import { restoreEligibilityOf, type RestoreEligibility, type RestoreEligibilityFacts } from "../../../rules/storage/restore-eligibility.js";
import { TimelineRecordError } from "./timeline-repository.js";
import { inspectAuthorityUpgradeStatus } from "./upgrade-status.js";
import { bindErrorOrigin } from "../../../models/failures/error-origins.js";
import { visitTimelineLogSpans } from "./profile-local-databases.js";
import { inspectDoctorOffThread, type AuthorityIdentityRead, type AuthorityReadIdentity, type ReadinessSnapshotRequest } from "./storage-doctor-worker.js";
import { inspectAuthorityReadIdentityReadOnly, inspectExistingDatabaseReadOnly, inspectSpanRunAuthorityReadOnly, withDirectReaderAdmission } from "./authority-stopped-reads.js";

export const StorageDoctorOptionsSchema = z.strictObject({
  stateRootTrustAnchor: z.string().min(1),
  stateRoot: z.string().min(1),
  authorityPath: z.string().min(1),
  backupDirectory: z.string().min(1),
  busyTimeoutMs: z.number().int().positive(),
});

/** Tested in order against the one-line message: the first match names the cause, and no match is `authority-unavailable`. */
export const STORAGE_HEALTH_CAUSE_RULES = deepFreeze([
  { pattern: /empty|missing/i, code: "authority-empty" },
  { pattern: /not a database|file is not a database|not the HR authority store/i, code: "authority-not-sqlite" },
  { pattern: /newer than supported/i, code: "authority-schema-newer" },
  { pattern: /strict record schema validation|failed native record validation|config-snapshot-fingerprint-mismatch/i, code: "authority-record-invalid" },
  { pattern: /schema|tables do not match registry|user_version/i, code: "authority-schema-mismatch" },
  { pattern: /migration owner/i, code: "authority-migration-locked" },
  { pattern: /foreign-key/i, code: "authority-foreign-key" },
  { pattern: /invariant/i, code: "authority-invariant" },
  { pattern: /database is locked|database table is locked/i, code: "authority-locked" },
  { pattern: /malformed|corrupt|quick_check/i, code: "authority-corrupt" },
] as const satisfies readonly { pattern: RegExp; code: StorageHealthCause["code"] }[]);

export function storageHealthCauseOf(error: unknown): StorageHealthCause {
  const summary = (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, " ").trim();
  const code = STORAGE_HEALTH_CAUSE_RULES.find(rule => rule.pattern.test(summary))?.code ?? "authority-unavailable";
  return StorageHealthCauseSchema.parse({ code, summary });
}

function spanFileLabel(fileName: string): string {
  // A schema-shaped filename can contain private data; report its digest instead.
  return `sha256:${createHash("sha256").update(fileName).digest("hex").replace(/(.{4})(?=.)/gu, "$1-")}`;
}

type PriorFailedRunEnd = Readonly<{
  pid: number;
  claimGeneration: number;
  priorTimestampMs: number;
}>;

type MutableSpanAuthorityRoot = {
  readonly queued: RunQueuedWire;
  finalAttempt: number;
  possibleExternalWrite: boolean;
  readonly streamIssues: string[];
  lastTimestampMs: number;
  terminal: boolean;
  priorFailedRunEnd: PriorFailedRunEnd | undefined;
  readonly taskSpans: Map<string, number>;
};

function addStreamIssue(root: MutableSpanAuthorityRoot, issue: string): void {
  if (!root.streamIssues.includes(issue)) root.streamIssues.push(issue);
}

function isRootLevelRunEvent(event: SpanEventWire): boolean {
  if (!("runId" in event)) return false;
  if (event.t === "span.started" || event.t === "span.ended") return event.kind === "run";
  return event.t === "run.claimed"
    || event.t === "run.requeued"
    || event.t === "gate.opened"
    || event.t === "gate.resolved"
    || event.t === "transaction.previewed";
}

function validateRunEventAgainstRoot(
  root: MutableSpanAuthorityRoot,
  event: Exclude<SpanEventWire, RunQueuedWire>,
  fileName: string,
  lineNumber: number,
  lastAttemptByItem: Map<string, number>,
  native = false,
): void {
  if (!("runId" in event)) return;
  if (event.t === "transaction.fenced") root.possibleExternalWrite = true;
  const location = `${spanFileLabel(fileName)}:${String(lineNumber)}`;
  const issue = (detail: string) => addStreamIssue(root, `${event.t} at ${location} ${detail}`);
  const task = (event.t === "span.started" || event.t === "span.ended") && event.kind === "task";
  const key = task ? `${String(event.attempt)}\0${event.spanPath}` : undefined;
  const expectedRootPath = root.queued.spanPath;
  const rootPrefix = `${expectedRootPath}/`;
  const timestampMs = Date.parse(event.ts);
  const failedEnd = root.priorFailedRunEnd;
  root.priorFailedRunEnd = undefined;
  const taskPath = failedEnd !== undefined && key !== undefined && event.spanPath.startsWith(rootPrefix)
    ? /^([^/#]+)#([1-9]\d*)\.([1-9]\d*)$/u.exec(event.spanPath.slice(rootPrefix.length)) : null;
  // A matching late task end must fit immediately before the failed run end.
  const lateFailedTaskEnd = native
    && failedEnd !== undefined
    && key !== undefined
    && event.t === "span.ended" && event.outcome === "failed"
    && failedEnd.pid === event.pid && root.taskSpans.get(key) === event.pid
    && taskPath?.[2] === String(failedEnd.claimGeneration) && NodeIdSchema.safeParse(taskPath[1]).success
    && PositiveIntSchema.safeParse(Number(taskPath[3])).success
    && timestampMs >= failedEnd.priorTimestampMs && timestampMs <= root.lastTimestampMs;
  if (native && event.t === "run.requeued") root.terminal = false;
  if (root.terminal && !lateFailedTaskEnd) issue("appears after its terminal run span");
  if (!lateFailedTaskEnd && timestampMs < root.lastTimestampMs) issue("precedes the prior run event timestamp");
  if (key !== undefined && event.t === "span.started") {
    if (root.taskSpans.has(key)) addStreamIssue(root, `task span at ${location} opens twice`);
    root.taskSpans.set(key, event.pid);
  }
  if (key !== undefined && event.t === "span.ended" && !root.taskSpans.delete(key)) {
    addStreamIssue(root, `task span at ${location} ends before its matching start`);
  }
  if (event.t === "span.ended" && event.kind === "run") {
    root.terminal = true;
    if (native && event.outcome === "failed" && event.failureId !== undefined && event.claimGeneration !== undefined) {
      root.priorFailedRunEnd = {
        pid: event.pid,
        claimGeneration: event.claimGeneration,
        priorTimestampMs: root.lastTimestampMs,
      };
    }
  }
  if (!lateFailedTaskEnd) root.lastTimestampMs = timestampMs;
  if (event.workflow !== root.queued.workflow) issue("workflow does not match root workflow");
  if (event.traceId !== root.queued.traceId) issue(`traceId ${event.traceId} does not match root ${root.queued.traceId}`);
  if (event.attempt !== root.finalAttempt) issue(`attempt ${String(event.attempt)} does not match current root attempt ${String(root.finalAttempt)}`);
  const taskScoped = task || event.t === "transaction.fenced" || event.t === "data.observed";
  if (taskScoped && event.parentSpanPath !== root.queued.traceId) issue("parentSpanPath must equal run root traceId");
  if (isRootLevelRunEvent(event)) {
    if (event.parentSpanPath !== undefined) issue("unexpectedly names a root parentSpanPath");
    if (event.spanPath !== expectedRootPath) issue("spanPath does not match the run root spanPath");
  } else if (!event.spanPath.startsWith(rootPrefix)) {
    issue("spanPath is not beneath the run root spanPath");
  }
  if (event.parentSpanPath !== undefined && event.parentSpanPath !== expectedRootPath && !event.parentSpanPath.startsWith(rootPrefix)) {
    issue("parentSpanPath is outside the run root spanPath");
  }
  if (event.t === "run.requeued") {
    if (native && event.nextAttempt === event.attempt) return;
    if (event.nextAttempt <= event.attempt) {
      issue(`next attempt ${String(event.nextAttempt)} did not strictly increase after ${String(event.attempt)}`);
      return;
    }
    const itemKey = `${root.queued.workflow}\u0000${root.queued.itemId}`;
    const previousItemAttempt = lastAttemptByItem.get(itemKey);
    if (previousItemAttempt !== undefined && event.nextAttempt <= previousItemAttempt) {
      addStreamIssue(
        root,
        `run.requeued item attempt ${String(event.nextAttempt)} did not strictly increase after ${String(previousItemAttempt)}`,
      );
    } else {
      lastAttemptByItem.set(itemKey, event.nextAttempt);
    }
    root.finalAttempt = event.nextAttempt;
  }
}

function immutableSpanRoot(root: MutableSpanAuthorityRoot): SpanAuthorityRunRoot {
  const queued = root.queued;
  return SpanAuthorityRunRootSchema.parse({
    ...(root.possibleExternalWrite ? { possibleExternalWrite: true } : {}),
    runId: queued.runId,
    workflow: queued.workflow,
    itemId: queued.itemId,
    traceId: queued.traceId,
    spanPath: queued.spanPath,
    parentRunId: queued.parentRunId,
    shape: queued.shape,
    priority: queued.priority,
    dryRun: queued.dryRun,
    retryOf: queued.retryOf,
    descriptorVersion: queued.descriptorVersion,
    contractFingerprint: queued.contractFingerprint,
    resolvedInstance: queued.resolvedInstance,
    configFingerprint: queued.configFingerprint,
    configSnapshotId: queued.configSnapshotId,
    queuedAt: queued.ts,
    reconstructed: queued.repair !== undefined,
    initialAttempt: queued.attempt,
    finalAttempt: root.finalAttempt,
    streamIssues: root.streamIssues,
  });
}

function spanAuthorityFold(sidecar = false) {
  const roots: MutableSpanAuthorityRoot[] = [];
  const firstRoot = new Map<string, MutableSpanAuthorityRoot>();
  const attempts = new Map<string, number>();
  // Last cursor of each run's events seen before its root; the events themselves are re-read from the snapshot.
  const pending = new Map<string, number>();
  const validate = (root: MutableSpanAuthorityRoot, row: TimelineEventRecord): void => {
    if (row.payload.kind !== "span" || row.payload.event.t === "run.queued") return;
    validateRunEventAgainstRoot(root, row.payload.event, `timeline:${row.workflow}:${row.retentionDate}`,
      row.cursor, attempts, row.source.kind === "native");
  };
  const visit = (row: TimelineEventRecord, earlier: EarlierRunEvents): void => {
    if (row.payload.kind !== "span" || !("runId" in row.payload.event)) return;
    const event = row.payload.event;
    if (event.t !== "run.queued") {
      const root = firstRoot.get(event.runId);
      if (root !== undefined) validate(root, row);
      else pending.set(event.runId, row.cursor);
      return;
    }
    const root: MutableSpanAuthorityRoot = {
      queued: event,
      finalAttempt: event.attempt,
      possibleExternalWrite: false,
      streamIssues: [],
      lastTimestampMs: Date.parse(event.ts),
      terminal: false,
      priorFailedRunEnd: undefined,
      taskSpans: new Map(),
    };
    roots.push(root);
    if (event.spanPath !== event.traceId) addStreamIssue(root, "run.queued root spanPath does not equal traceId");
    if (event.parentSpanPath !== undefined) addStreamIssue(root, "run.queued root unexpectedly names parentSpanPath");
    const duplicate = firstRoot.get(event.runId);
    if (duplicate === undefined) firstRoot.set(event.runId, root);
    else {
      const issue = `duplicate run.queued root for run ${event.runId}`;
      addStreamIssue(duplicate, issue);
      addStreamIssue(root, issue);
    }
    const key = `${event.workflow}\0${event.itemId}`;
    const previous = attempts.get(key);
    if (previous !== undefined && event.attempt <= previous) {
      addStreamIssue(root, `run.queued item attempt ${String(event.attempt)} did not strictly increase after ${String(previous)}`);
    }
    attempts.set(key, event.attempt);
    const lastPrior = pending.get(event.runId);
    pending.delete(event.runId);
    if (lastPrior !== undefined) {
      if (event.repair !== undefined) {
        const repair = event.repair;
        if (!sidecar && repair.kind === "timeline-authority-reconstruction" && lastPrior > repair.priorCursor) {
          addStreamIssue(root, "timeline repair does not cover the preceding event cursor");
        }
        earlier(event.runId, row.cursor, (entry) => validate(root, entry));
      } else addStreamIssue(root, "run.queued appears after prior run event(s) without authority-reconstruction repair");
    }
  };
  return { visit, roots: () => roots.map(immutableSpanRoot) };
}

function assertDirectAuthorityName(name: string) {
  if (name !== basename(name) || name === "." || name === "..") {
    throw new SafeSpanCorpusError("timeline authority must be a direct state-root file");
  }
}

function timelineAuthorityCorpus(admission: RuntimeAdmission, authorityPath: string, busyTimeoutMs: number,
  { includeRecoveryEvidence, includeLogDiagnostics }: Readonly<{ includeRecoveryEvidence: boolean; includeLogDiagnostics: boolean }>) {
  const file = fileStatus(authorityPath);
  if (!file.isFile() || file.isSymbolicLink()) throw new SafeSpanCorpusError("timeline authority is not a regular no-follow file");
  const authority = spanAuthorityFold();
  const snapshot = AuthorityDatabase.inspectTimelineReadOnly(admission, authorityPath, authority.visit, busyTimeoutMs, includeRecoveryEvidence);
  const after = fileStatus(authorityPath);
  if (file.dev !== after.dev || file.ino !== after.ino) throw new SafeSpanCorpusError("timeline authority file changed identity during inspection");
  let roots = authority.roots();
  if (includeLogDiagnostics) {
    const diagnostics = spanAuthorityFold(true);
    visitTimelineLogSpans(".", admission.profileBinding, busyTimeoutMs, diagnostics.visit);
    const byRun = new Map(diagnostics.roots().map(root => [root.runId, root]));
    roots = roots.map(root => {
      const log = byRun.get(root.runId);
      if (log === undefined) return root;
      const issues = log.traceId === root.traceId && log.workflow === root.workflow ? log.streamIssues
        : ["timeline log root identity disagrees with durable run evidence"];
      return { ...root, streamIssues: [...new Set([...root.streamIssues, ...issues])] };
    });
  }
  return { roots, ...snapshot, databaseBytes: privateFileNumber(file.size) };
}

/** Quarantined SQLite is diagnostic recovery evidence only; it never feeds a current view. */
function inspectPreservedDirectory<T>(databaseBytes: number, inspect: (names: readonly string[]) => T) {
  return withNoFollowRelativeDirectory("backups", "backup directory", true, () =>
    withNoFollowRelativeDirectory("suspects", "preserved authority directory", true, directory => {
      const inventory = observePreservedDirectory(databaseBytes);
      const value = inspect(inventory.databases);
      const revision = verifyPreservedDirectory(directory, inventory);
      return { value, revision };
    }));
}

function observePreservedDirectory(databaseBytes: number) {
  const names = readdirSync(".").sort();
  if (names.length > 384) throw new SafeSpanCorpusError("preserved authority file count exceeds the inspection limit");
  const databases = names.filter((name) => /^suspect-\d{17}-[0-9a-f-]{36}\.sqlite$/u.test(name));
  if (databases.length > 128) throw new SafeSpanCorpusError("preserved authority database count exceeds the inspection limit");
  const accepted = new Set(databases.flatMap((name) => [name, `${name}-wal`, `${name}-shm`]));
  if (names.some((name) => !accepted.has(name))) throw new SafeSpanCorpusError("preserved authority directory contains an unexpected entry");
  // Allow three current-size images with room for their SQLite companions.
  const maxBytes = Math.max(256 * 1024 * 1024, 4 * databaseBytes);
  let bytes = 0;
  const observed = new Map<string, Stats | BigIntStats>();
  for (const name of names) {
    const file = fileStatus(name);
    if (!isDirectPreservedFile(file)) {
      throw new SafeSpanCorpusError("preserved authority is not a direct regular file");
    }
    bytes += privateFileNumber(file.size);
    if (bytes > maxBytes) throw new SafeSpanCorpusError("preserved authority bytes exceed the inspection limit");
    observed.set(name, file);
  }
  return { accepted, databases, names, observed };
}

function verifyPreservedDirectory(directory: Parameters<typeof sameDirectoryIdentity>[1],
  { accepted, names, observed }: ReturnType<typeof observePreservedDirectory>) {
  const afterNames = readdirSync(".").sort();
  if (!sameDirectoryIdentity(process.platform === "win32" ? statSync(".", { bigint: true }) : statSync("."), directory)
    || names.some((name) => !afterNames.includes(name))) {
    throw new SafeSpanCorpusError("preserved authority directory changed during inspection");
  }
  // A read-only SQLite connection may initialize an empty WAL and shared-memory
  // cache for a checkpointed copy. Neither carries a new authority transaction.
  for (const name of afterNames.filter((name) => !observed.has(name))) {
    const file = fileStatus(name);
    const cache = accepted.has(name) && (name.endsWith("-shm") || (name.endsWith("-wal") && privateFileNumber(file.size) === 0));
    if (!cache || !isDirectPreservedFile(file) || file.size > 64 * 1024) {
      throw new SafeSpanCorpusError("preserved authority directory changed during inspection");
    }
  }
  for (const [name, before] of observed) {
    const after = fileStatus(name);
    // SQLite read locks may update the shared-memory cache. The database and
    // WAL carry authority bytes; their identities and timestamps stay fixed.
    if (!samePreservedFile(name, before, after)) {
      throw new SafeSpanCorpusError("preserved authority file changed during inspection");
    }
  }
  return JSON.stringify([String(directory.device), String(directory.inode), ...Array.from(observed, ([name, file]) =>
    [name, String(file.dev), String(file.ino), String(file.size), ...(name.endsWith("-shm") ? [] : [String(fileModified(file)), String(fileChanged(file))])])]);
}

function displacedAuthorityProblems(currentEvidence: TimelineRecoveryEvidence, paths: readonly string[],
  read: (path: string) => PreservedRecoveryEvidence) {
  if (currentEvidence === undefined) throw new SafeSpanCorpusError("current recovery evidence was not inspected");
  const retained = new Map(currentEvidence.runs.map((run) => [run.runId, run]));
  const deleted = new Map(currentEvidence.deleted.map((run) => [run.runId, run]));
  const findings = new Map<string, { state: "missing" | "restore-loss"; runId: string; possibleExternalWrite?: true }>();
  for (const path of paths) {
    for (const run of read(path).runs) {
      const tombstone = deleted.get(run.runId);
      if (tombstone !== undefined) {
        if (tombstone.workflow !== run.workflow || tombstone.traceId !== run.traceId) {
          throw new SafeSpanCorpusError("preserved authority conflicts with a current deletion identity");
        }
        continue;
      }
      const owner = retained.get(run.runId);
      if (owner !== undefined && (owner.workflow !== run.workflow || owner.traceId !== run.traceId)) {
        throw new SafeSpanCorpusError("preserved authority conflicts with a current run identity");
      }
      if (owner !== undefined && owner.version >= run.version
        && run.attemptIds.every((id) => owner.attemptIds.includes(id))
        && run.confirmations.every((digest) => owner.confirmations.includes(digest))) continue;
      const prior = findings.get(run.runId);
      findings.set(run.runId, { state: owner === undefined ? "missing" : "restore-loss", runId: run.runId,
        ...(run.possibleExternalWrite || prior?.possibleExternalWrite === true ? { possibleExternalWrite: true as const } : {}) });
    }
  }
  return [...findings.values()];
}

type TimelineRecoveryEvidence = ReturnType<typeof readTimelineAuthoritySnapshot>["recoveryEvidence"];
type PreservedRecoveryEvidence = ReturnType<typeof readPreservedRecoveryEvidence>;
type SpanCorpus = Pick<ReturnType<typeof timelineAuthorityCorpus>, "roots" | "authorityContentFingerprint" | "authorityGeneration">;

function reconcileSpanAuthority(
  authorityPath: string,
  readCorpus: () => { corpus: SpanCorpus; displaced: ReturnType<typeof displacedAuthorityProblems> },
  readRuns: (roots: readonly SpanAuthorityRunRoot[]) => SpanAuthorityReadSnapshot,
): Readonly<{
  reconciliation: z.infer<typeof SpanAuthorityReconciliationSchema>;
  tombstoneOrdinalFindings?: SpanAuthorityReadSnapshot["tombstoneOrdinalFindings"];
  authorityIdentity?: Readonly<{ authorityGeneration: number; authorityContentFingerprint: string }>;
}> {
  let corpus: SpanCorpus, displaced: ReturnType<typeof displacedAuthorityProblems>;
  try {
    ({ corpus, displaced } = readCorpus());
  } catch (error) {
    return { reconciliation: spanSourceFailure(error) };
  }

  let snapshot: ReturnType<typeof AuthorityDatabase.inspectSpanRunAuthorityReadOnly>;
  try {
    snapshot = readRuns(corpus.roots);
  } catch (error) {
    foldedCause(error);
    return {
      reconciliation: SpanAuthorityReconciliationSchema.parse({
        state: "unavailable",
        cause: {
          code: "span-authority-unavailable",
          summary: `authority ${basename(authorityPath)} could not reconcile span run IDs (${errnoCode(error)})`,
        },
      }),
    };
  }
  if (snapshot.authorityGeneration !== corpus.authorityGeneration
    || snapshot.authorityContentFingerprint !== corpus.authorityContentFingerprint) {
    if (snapshot.authorityGeneration > corpus.authorityGeneration) {
      throw new StorageDoctorObservationChangedError({ cause: { initial: authorityIdentityOf(corpus), final: authorityIdentityOf(snapshot) } });
    }
    return { reconciliation: SpanAuthorityReconciliationSchema.parse({ state: "unavailable",
      cause: { code: "span-authority-unavailable", summary: "timeline and run authority changed between read snapshots; inspect again" },
    }) };
  }
  const resolutions = snapshot.resolutions;
  const liveRunCount = resolutions.filter(({ state }) => state === "live").length;
  const deleted = resolutions.flatMap((resolution) => resolution.state === "deleted"
    ? [{
      runId: resolution.runId,
      workflow: resolution.workflow,
      traceId: resolution.traceId,
      origin: resolution.origin,
      commandId: resolution.commandId,
      deletedAt: resolution.deletedAt,
    }]
    : []);
  const malformedResolutionKeys = new Set(resolutions.flatMap((resolution) =>
    resolution.state === "malformed" ? [`${resolution.table}\0${resolution.runId}`] : []));
  const problems = snapshot.malformedRecords.length > 0
    ? [
        ...resolutions.filter((resolution) => resolution.state === "malformed"),
        ...snapshot.malformedRecords.filter((record) => !malformedResolutionKeys.has(
          `${record.source === "current" ? "runs" : "archived_runs"}\0${record.recordKey}`)),
      ]
    : [
        ...resolutions.filter((resolution) => resolution.state === "missing" || resolution.state === "malformed"),
        ...snapshot.missingSpanRunIds.map((runId) => ({ state: "missing-span" as const, runId })),
        ...displaced,
      ];
  return {
    tombstoneOrdinalFindings: snapshot.tombstoneOrdinalFindings,
    reconciliation: SpanAuthorityReconciliationSchema.parse(problems.length === 0
      ? { state: "reconciled", streamRunCount: corpus.roots.length, liveRunCount, deleted }
      : { state: "degraded", streamRunCount: corpus.roots.length, liveRunCount, deleted, problems }),
    authorityIdentity: {
      authorityGeneration: snapshot.authorityGeneration,
      authorityContentFingerprint: snapshot.authorityContentFingerprint,
    },
  };
}

function authorityIdentityOf(input: AuthorityReadIdentity): AuthorityReadIdentity {
  return {
    authorityGeneration: input.authorityGeneration,
    authorityContentFingerprint: input.authorityContentFingerprint,
  };
}

function sameAuthorityIdentity(left: AuthorityReadIdentity, right: AuthorityReadIdentity): boolean {
  return left.authorityGeneration === right.authorityGeneration
    && left.authorityContentFingerprint === right.authorityContentFingerprint;
}

function inspectAuthorityIdentity(read: () => AuthorityReadIdentity): AuthorityIdentityRead {
  try {
    return { state: "available", identity: authorityIdentityOf(read()) };
  } catch (error) { return { state: "unavailable", cause: foldedCause(error, false) }; }
}

function authorityIdentityState(read: AuthorityIdentityRead): string {
  return read.state === "available" ? "available" : read.cause.code;
}

export class StorageDoctorObservationChangedError extends Error {
  constructor(options: ErrorOptions) {
    super("authority changed while the storage doctor awaited external evidence; inspect again", options);
    this.name = "StorageDoctorObservationChangedError";
  }
}
bindErrorOrigin(StorageDoctorObservationChangedError, "storage-doctor-observation-changed");

function authorityIdentityChanged(
  initial: AuthorityIdentityRead,
  final: AuthorityIdentityRead,
): Error {
  if (initial.state === "unavailable" && initial.cause.code === "authority-locked"
    || final.state === "unavailable" && final.cause.code === "authority-locked") {
    return new StorageDoctorObservationChangedError({ cause: { initial, final } });
  }
  if (initial.state === "available" && final.state === "available"
    && final.identity.authorityGeneration > initial.identity.authorityGeneration) {
    return new StorageDoctorObservationChangedError({ cause: { initial, final } });
  }
  return new Error(
    `authority changed while the storage doctor awaited external evidence (initial=${authorityIdentityState(initial)}; final=${authorityIdentityState(final)})`,
    { cause: { initial, final } },
  );
}

function sameDoctorObservation(initial: AuthorityIdentityRead, final: AuthorityIdentityRead): boolean {
  if (initial.state === "available" && final.state === "available") return sameAuthorityIdentity(initial.identity, final.identity);
  return initial.state === "unavailable" && final.state === "unavailable"
    && initial.cause.code === final.cause.code && initial.cause.summary === final.cause.summary;
}

function assertDoctorIdentity(initial: AuthorityIdentityRead, final: AuthorityIdentityRead, spanIdentity?: AuthorityReadIdentity) {
  if (!sameDoctorObservation(initial, final)) throw authorityIdentityChanged(initial, final);
  if (spanIdentity === undefined) return;
  if (initial.state === "unavailable") throw new Error("span authority became identifiable after the storage doctor's initial authority read");
  if (!sameAuthorityIdentity(initial.identity, spanIdentity)) {
    throw new Error("span authority snapshot does not match the storage doctor's initial authority identity");
  }
}

export const SpanAuthorityHealthSummarySchema = z.strictObject({
  state: z.enum(["healthy", "degraded"]),
  summary: z.string().min(1),
});
export type SpanAuthorityHealthSummary = z.infer<typeof SpanAuthorityHealthSummarySchema>;

/** One health judgment consumed by preflight and the CLI; deleted evidence is accounted evidence. */
export function summarizeSpanAuthorityReconciliation(input: unknown): SpanAuthorityHealthSummary {
  const reconciliation = SpanAuthorityReconciliationSchema.parse(input);
  if (reconciliation.state === "reconciled") {
    return SpanAuthorityHealthSummarySchema.parse({
      state: "healthy",
      summary: `span/authority identities reconcile (${String(reconciliation.liveRunCount)} current, `
        + `${String(reconciliation.deleted.length)} deleted)`,
    });
  }
  if (reconciliation.state === "degraded") {
    const kinds = [...new Set(reconciliation.problems.map(({ state }) => state))].sort();
    return SpanAuthorityHealthSummarySchema.parse({
      state: "degraded",
      summary: `span/authority reconciliation is degraded (${kinds.join(", ")})`,
    });
  }
  return SpanAuthorityHealthSummarySchema.parse({
    state: "degraded",
    summary: `span/authority reconciliation is unavailable: ${reconciliation.cause.code}`,
  });
}

/** One verified candidate's eligibility, decided only while the admission that inspected it is live. */
export function candidateRestoreEligibility(admission: RuntimeAdmission, facts: RestoreEligibilityFacts): RestoreEligibility {
  admission.assertLive();
  return restoreEligibilityOf(facts);
}

type CandidateWithMtime = Readonly<{
  candidate: RestoreCandidate;
  modifiedMs: number;
}>;

async function inspectCandidates(
  admission: RuntimeAdmission,
  directory: string,
  authorityInspection: AuthorityCopyInspection | undefined,
  stateRoot: string,
  clock: Clock,
): Promise<readonly CandidateWithMtime[]> {
  requireDatabaseSourcePath(join(directory, "probe"));
  try { fileStatus(directory); } catch (error) { if (errnoCode(error) === "ENOENT") return []; throw error; }
  const manifestNames = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.name.endsWith(".manifest.json"))
    .map(({ name }) => name)
    .sort();
  const candidates: CandidateWithMtime[] = [];
  for (const manifestFileName of manifestNames) {
    const manifestPath = join(directory, manifestFileName);
    const modifiedMs = Number(fileStatus(manifestPath).mtimeMs);
    try {
      requireDatabaseSourcePath(manifestPath);
      if (join(stateRoot, "state.db") !== join(admission.stateRoot, "state.db")) throw new Error("backup-location-active-path-mismatch");
      const verified = await verifyBackupManifestAtPath(admission, manifestPath);
      const ageMs = clock.nowMs() - Date.parse(verified.manifest.createdAt);
      if (ageMs < 0) throw new Error(`backup manifest ${manifestFileName} was created in the future`);
      const generationGap = authorityInspection === undefined
        ? { state: "unavailable" as const, reason: "live authority generation is unavailable" }
        : {
            state: "known" as const,
            value: Math.max(0, authorityInspection.authorityGeneration - verified.manifest.authorityGeneration),
          };
      const restoreEligibility = candidateRestoreEligibility(admission, { schemaVersion: verified.manifest.schemaVersion,
        authorityAvailable: authorityInspection !== undefined, samePersonValid: () => {
          try {
            validateSamePersonRestoreCandidate({ admission, activeAuthorityPath: join(stateRoot, "state.db"), verifiedBackup: verified });
            return true;
          } catch { return false; }
        } });
      candidates.push({
        modifiedMs,
        candidate: RestoreCandidateSchema.parse({
          state: "verified-compatible",
          selection: "single-database",
          schemaVersion: verified.manifest.schemaVersion,
          restoreEligibility,
          manifestFileName,
          backupFileName: verified.manifest.backupFileName,
          createdAt: verified.manifest.createdAt,
          authorityGeneration: verified.manifest.authorityGeneration,
          ageMs,
          generationGap,
        }),
      });
    } catch {
      candidates.push({
        modifiedMs,
        candidate: RestoreCandidateSchema.parse({
          state: "invalid",
          manifestFileName,
          cause: StorageHealthCauseSchema.parse({
            code: "backup-invalid",
            summary: "The selected backup could not be authenticated as a complete readable recovery source. Check its manifest, identity, databases and retained files.",
          }),
        }),
      });
    }
  }
  return candidates.sort((left, right) => right.modifiedMs - left.modifiedMs);
}

/** No credential value or value-bearing error may escape this presence observer. */
function inspectCredentialPresence(admission: RuntimeAdmission, stateRoot: string, credentials: CredentialStore | undefined) {
  try {
    if (credentials === undefined) throw new Error("credential-presence-owner-required");
    return ProtectedSettingsInspectionSchema.parse({ state: "available", entries: observeCredentialPresence(credentials, admission) });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: { admission, credentials } }); }
    return ProtectedSettingsInspectionSchema.parse({ state: "unavailable", cause: {
      code: "authority-unavailable",
      summary: `credentials in ${basename(join(stateRoot, "credentials"))} could not be verified read-only`,
    } });
  }
}

const StorageReadinessReportSchema = StorageDoctorReportSchema.pick({ authority: true, spanAuthority: true, protectedSettings: true, authorityUpgrades: true });
export type StorageReadinessReport = z.infer<typeof StorageReadinessReportSchema>;

/** An unproved closure or a changed observation never folds into a finding. */
function foldedCause(error: unknown, lockedChangesObservation = true) {
  if (hasUnprovedSourceClosure(error)) throw error;
  const cause = storageHealthCauseOf(error);
  if (isAuthoritySourceChanged(error) || (lockedChangesObservation && cause.code === "authority-locked")) throw new StorageDoctorObservationChangedError({ cause: error });
  return cause;
}

function probeDoctorAuthority(read: () => AuthorityCopyInspection) {
  try { return { authorityInspection: read(), authorityCause: undefined }; }
  catch (error) { return { authorityInspection: undefined, authorityCause: foldedCause(error) }; }
}

function readIsolatedSpanCorpus({ path, preserved, busyTimeoutMs }: ReadinessSnapshotRequest, fingerprint?: ReturnType<typeof fingerprintForInspectedImage>) {
  const fold = spanAuthorityFold();
  const timeline = readTimelineAuthoritySnapshot(path, fold.visit, { busyTimeoutMs, includeRecoveryEvidence: preserved !== undefined, ...(fingerprint === undefined ? {} : { fingerprint }) });
  const displaced = preserved === undefined ? [] : displacedAuthorityProblems(timeline.recoveryEvidence, preserved,
    candidate => withReadonlyAuthoritySnapshot(candidate, readPreservedRecoveryEvidence, busyTimeoutMs));
  return { corpus: { ...timeline, roots: fold.roots() }, displaced };
}

/** Worker entry: paths refer only to private copies the caller retains until the worker replies or exits. */
export function inspectReadinessSnapshot({ path, preserved, busyTimeoutMs }: ReadinessSnapshotRequest) {
  return withOperationProof(() => {
    let inspectedImage: string | undefined;
    const { authorityInspection, authorityCause } = probeDoctorAuthority(() =>
      inspectExistingDatabaseReadOnly(path, busyTimeoutMs, false, location => { inspectedImage = location; }));
    const fingerprint = authorityInspection === undefined ? undefined : fingerprintForInspectedImage(inspectedImage, authorityInspection.authorityContentFingerprint);
    const readIdentity = () => inspectAuthorityIdentity(() => inspectAuthorityReadIdentityReadOnly(path, busyTimeoutMs, undefined, fingerprint));
    const initial: AuthorityIdentityRead = authorityInspection === undefined ? readIdentity() : { state: "available", identity: authorityIdentityOf(authorityInspection) };
    const span = reconcileSpanAuthority("state.db", () => readIsolatedSpanCorpus({ path, preserved, busyTimeoutMs }, fingerprint),
      roots => inspectSpanRunAuthorityReadOnly(path, roots, busyTimeoutMs, fingerprint));
    const authority = authorityInspection === undefined ? { state: "degraded", cause: authorityCause } : { state: "healthy", inspection: authorityInspection };
    return { initial, final: readIdentity(), authority, spanAuthority: span.reconciliation, spanIdentity: span.authorityIdentity };
  });
}

function spanSourceFailure(error: unknown) {
  foldedCause(error);
  return SpanAuthorityReconciliationSchema.parse({ state: "unavailable", cause: { code: "span-stream-invalid",
    summary: error instanceof SafeSpanCorpusError || error instanceof TimelineRecordError ? error.message : `span corpus spans could not be safely inspected (${errnoCode(error)})` } });
}

function preparePreservedImages(admission: RuntimeAdmission, options: z.infer<typeof StorageDoctorOptionsSchema>, snapshot: boolean) {
  return withStateRootWorkingDirectory(options.stateRootTrustAnchor, options.stateRoot, () => {
    const authorityName = relative(options.stateRoot, options.authorityPath);
    assertDirectAuthorityName(authorityName);
    const file = fileStatus(authorityName);
    if (!file.isFile() || file.isSymbolicLink()) throw new SafeSpanCorpusError("timeline authority is not a regular no-follow file");
    return { preserved: inspectPreservedDirectory(privateFileNumber(file.size), names => snapshot ? names.map(name => {
      const path = resolve(name);
      admission.checks.assertReadOnlyAuthorityDatabase(path);
      return createReadonlyAuthoritySnapshot(path);
    }) : []) };
  }).preserved;
}

async function inspectLiveReadiness(admission: RuntimeAdmission, options: z.infer<typeof StorageDoctorOptionsSchema>,
  context: Readonly<{ clock: Clock; credentials: CredentialStore | undefined; signal?: AbortSignal }>) {
  const { authorityPath, stateRoot, busyTimeoutMs } = options;
  const readImage = () => probeReadinessImage(() => {
    admission.checks.assertReadOnlyAuthorityDatabase(authorityPath);
    if (!existsSync(authorityPath) || statSync(authorityPath).size === 0) throw new Error("authority database state.db is missing or empty");
    return createReadonlyAuthoritySnapshot(authorityPath);
  });
  const source = readImage();
  let preservedImages: ReturnType<typeof preparePreservedImages>, spanFailure: ReturnType<typeof spanSourceFailure> | undefined;
  try { preservedImages = preparePreservedImages(admission, options, true); } catch (error) { spanFailure = spanSourceFailure(error); }
  const report = source.state === "available" ? await readReadinessWorker(admission, {
    path: source.image.path, busyTimeoutMs, preserved: preservedImages?.value.map(image => image.path),
  }, context.signal) : undefined;
  // The cheap reads come before the final custody checks, so every finding describes the same observation.
  const protectedSettings = inspectCredentialPresence(admission, stateRoot, context.credentials), authorityUpgrades = inspectAuthorityUpgradeStatus(admission, authorityPath, busyTimeoutMs, context.clock);
  requireRuntimeAdmission(admission);
  if (source.state === "available") { admission.checks.assertReadOnlyAuthorityDatabase(authorityPath); source.image.assertUnchanged(); }
  else assertSameUnavailableImage(source.cause, readImage());
  preservedImages?.value.forEach(image => image.assertUnchanged());
  if (spanFailure === undefined) assertSamePreservedDirectory(admission, options, preservedImages?.revision);
  if (report !== undefined) assertDoctorIdentity(report.initial, report.final, report.spanIdentity);
  return StorageReadinessReportSchema.parse({ ...liveReadinessFindings(source, report, spanFailure), protectedSettings, authorityUpgrades });
}

function assertSameUnavailableImage(initial: z.infer<typeof StorageHealthCauseSchema>, final: ReturnType<typeof probeReadinessImage>) {
  if (final.state === "available" || final.cause.code !== initial.code || final.cause.summary !== initial.summary)
    throw new StorageDoctorObservationChangedError({ cause: new Error("authority database availability changed during inspection") });
}

function assertSamePreservedDirectory(admission: RuntimeAdmission, options: z.infer<typeof StorageDoctorOptionsSchema>, revision: string | undefined) {
  try { if (preparePreservedImages(admission, options, false)?.revision === revision) return; }
  catch (error) { if (hasUnprovedSourceClosure(error)) throw error; throw new StorageDoctorObservationChangedError({ cause: error }); }
  throw new StorageDoctorObservationChangedError({ cause: new Error("preserved authority directory changed during inspection") });
}

const liveReadinessFindings = (source: ReturnType<typeof probeReadinessImage>, report: Awaited<ReturnType<typeof readReadinessWorker>> | undefined,
  spanFailure: ReturnType<typeof spanSourceFailure> | undefined) => ({
  authority: report?.authority ?? (source.state === "unavailable" ? { state: "degraded" as const, cause: source.cause } : undefined),
  spanAuthority: spanFailure ?? report?.spanAuthority ?? spanSourceFailure(new Error("authority-image-unavailable")),
});

function probeReadinessImage(read: () => ReturnType<typeof createReadonlyAuthoritySnapshot>) {
  try { return { state: "available" as const, image: read() }; }
  catch (error) { return { state: "unavailable" as const, cause: foldedCause(error) }; }
}

async function readReadinessWorker(admission: RuntimeAdmission, request: ReadinessSnapshotRequest, signal?: AbortSignal) {
  const reply = await inspectDoctorOffThread(request, signal);
  if (reply.kind === "result") return reply.evidence;
  if (reply.kind === "changed") throw new StorageDoctorObservationChangedError({ cause: new Error("storage-doctor-worker-observation-changed") });
  throw retainAuthoritySourceClosure([new Error("storage-doctor-worker-closure-unproved")], { admission });
}

/** A readiness pass skips backup verification and workbook payload decode; it reports only what it inspected. */
export async function doctorAuthorityStorage(admission: RuntimeAdmission, input: unknown, clock?: Clock, credentials?: CredentialStore, owner?: AuthorityImageOwner, readiness?: false): Promise<StorageDoctorReport>;
export async function doctorAuthorityStorage(admission: RuntimeAdmission, input: unknown, clock: Clock | undefined, credentials: CredentialStore | undefined, owner: AuthorityImageOwner | undefined, readiness: true, signal?: AbortSignal): Promise<StorageReadinessReport>;
export async function doctorAuthorityStorage(admission: RuntimeAdmission, input: unknown, clock: Clock = systemClock, credentials?: CredentialStore, owner?: AuthorityImageOwner, readiness = false, signal?: AbortSignal): Promise<StorageDoctorReport | StorageReadinessReport> {
  try {
    const authorityPath = resolve(StorageDoctorOptionsSchema.parse(input).authorityPath);
    // The process holding the authority open reads one image of it per pass, so concurrent writers such as peer heartbeats cannot invalidate the pass.
    return await withActiveAuthorityObservation(authorityPath, owner, () => inspectAuthorityStorage(admission, input, clock, { credentials, readiness, ...(readiness && owner !== undefined ? { offThread: { signal } } : {}) }));
  }
  catch (error) {
    // A live write during any snapshot copy or read is a changed observation; real damage still reports unhealthy.
    if (isAuthoritySourceChanged(error)) throw new StorageDoctorObservationChangedError({ cause: error });
    throw error;
  }
}

function readStoppedSpanCorpus(admission: RuntimeAdmission, authorityName: string, busyTimeoutMs: number, includeLogDiagnostics: boolean) {
  assertDirectAuthorityName(authorityName);
  const corpus = timelineAuthorityCorpus(admission, authorityName, busyTimeoutMs, { includeRecoveryEvidence: existsSync(join("backups", "suspects")), includeLogDiagnostics });
  const displaced = inspectPreservedDirectory(corpus.databaseBytes, names => displacedAuthorityProblems(corpus.recoveryEvidence, names,
    name => AuthorityDatabase.inspectPreservedRecoveryEvidenceReadOnly(admission, name, busyTimeoutMs)))?.value ?? [];
  return { corpus, displaced };
}

function readStoppedSpanAuthority(admission: RuntimeAdmission, options: z.infer<typeof StorageDoctorOptionsSchema>, includeLogDiagnostics: boolean) {
  const { authorityPath, stateRoot, stateRootTrustAnchor, busyTimeoutMs } = options;
  return reconcileSpanAuthority(authorityPath, () => withStateRootWorkingDirectory(stateRootTrustAnchor, stateRoot,
    () => readStoppedSpanCorpus(admission, relative(stateRoot, authorityPath), busyTimeoutMs, includeLogDiagnostics)),
  roots => AuthorityDatabase.inspectSpanRunAuthorityReadOnly(admission, authorityPath, roots, busyTimeoutMs));
}

async function inspectAuthorityStorage(admission: RuntimeAdmission, input: unknown, clock: Clock,
  { credentials, readiness, offThread }: Readonly<{ credentials: CredentialStore | undefined; readiness: boolean; offThread?: { signal: AbortSignal | undefined } }>,
): Promise<StorageDoctorReport | StorageReadinessReport> {
  return withOperationProof(async () => {
    requireRuntimeAdmission(admission);
    const options = StorageDoctorOptionsSchema.parse(input);
    const authorityPath = resolve(options.authorityPath);
    const stateRootTrustAnchor = resolve(options.stateRootTrustAnchor);
    const stateRoot = resolve(options.stateRoot);
    const backupDirectory = resolve(options.backupDirectory);
    if (stateRoot !== admission.stateRoot || authorityPath !== join(stateRoot, "state.db")
      || backupDirectory !== join(stateRoot, "backups", "authority")) {
      throw new Error("runtime-admission: storage doctor roots differ from active locator");
    }
    // An unproved closure anywhere in the live pass stays on the admission, which then refuses release.
    if (offThread !== undefined) return inspectLiveReadiness(admission, { ...options, authorityPath, stateRoot, stateRootTrustAnchor },
      { clock, credentials, ...(offThread.signal === undefined ? {} : { signal: offThread.signal }) }).catch((error: unknown) => withDirectReaderAdmission(admission, () => { throw error; }));
    const sourceDatabaseIdentity = AuthorityDatabase.sourceDatabaseIdentity(admission.authorityBackupExpectedSource());
    const readIdentity = () => inspectAuthorityIdentity(() => AuthorityDatabase.inspectAuthorityReadIdentityReadOnly(admission, authorityPath, options.busyTimeoutMs));
    const { authorityInspection, authorityCause } = probeDoctorAuthority(() =>
      AuthorityDatabase.inspectExistingReadOnly(admission, authorityPath, options.busyTimeoutMs, !readiness));
    const initialAuthorityRead: AuthorityIdentityRead = authorityInspection === undefined
      ? readIdentity()
      : { state: "available", identity: authorityIdentityOf(authorityInspection) };

    const initialRecovery = inspectStorageRecovery(admission, sourceDatabaseIdentity);
    let candidates: readonly CandidateWithMtime[] = [];
    let candidateInspectionFailed = false;
    if (!readiness) try {
      candidates = await inspectCandidates(admission,backupDirectory, authorityInspection, stateRoot, clock);
    } catch { candidateInspectionFailed = true; }
    const first = candidates[0];
    const latestVerified = candidates
      .filter((entry): entry is CandidateWithMtime & { candidate: Extract<RestoreCandidate, { state: "verified-compatible" }> } => (
        entry.candidate.state === "verified-compatible"
      ))
      .sort((left, right) => Date.parse(right.candidate.createdAt) - Date.parse(left.candidate.createdAt))[0];

    const backup = backupHealthOf({ inspectionFailed: candidateInspectionFailed, newest: first?.candidate,
      latestVerified: latestVerified?.candidate, manifestCount: candidates.length, directoryName: basename(backupDirectory) });

    const spanAuthorityRead = readStoppedSpanAuthority(admission, { ...options, authorityPath, stateRoot, stateRootTrustAnchor }, !readiness);
    const spanAuthority = spanAuthorityRead.reconciliation;
    const protectedSettings = inspectCredentialPresence(admission, stateRoot, credentials);
    const authorityUpgrades = inspectAuthorityUpgradeStatus(admission, authorityPath, options.busyTimeoutMs, clock);
    const finalAuthorityRead = readIdentity();
    assertDoctorIdentity(initialAuthorityRead, finalAuthorityRead, spanAuthorityRead.authorityIdentity);
    const authority = authorityInspection === undefined
      ? { state: "degraded" as const, cause: authorityCause }
      : { state: "healthy" as const, inspection: authorityInspection };
    if (readiness) return StorageReadinessReportSchema.parse({ authority, spanAuthority, protectedSettings, authorityUpgrades });
    const finalRecovery = inspectStorageRecovery(admission, sourceDatabaseIdentity);
    const recovery = initialRecovery.identity === finalRecovery.identity ? finalRecovery.report
      : recoveryInspectionOf({ inspection: "changed", findings: finalRecovery.report.state === "clear" ? [] : finalRecovery.report.findings });
    return StorageDoctorReportSchema.parse({
      recovery,
      authorityUpgrades,
      kind: "authority-storage-doctor",
      tombstoneOrdinals: spanAuthorityRead.tombstoneOrdinalFindings === undefined
        ? { state: "unavailable", cause: { code: "authority-unavailable", summary: "tombstone ordinals could not be verified in the span authority snapshot" } }
        : { state: "available", findings: spanAuthorityRead.tombstoneOrdinalFindings },
      protectedSettings,
      mode: "read-only",
      checkedAt: clock.now().toISOString(),
      sourceDatabaseIdentity,
      authority,
      counts: authorityInspection === undefined
        ? { state: "unavailable", cause: authorityCause }
        : { state: "available", values: authorityInspection.counts },
      spanAuthority,
      backup,
      restoreCandidates: candidates.map(({ candidate }) => candidate),
    });
  });
}
