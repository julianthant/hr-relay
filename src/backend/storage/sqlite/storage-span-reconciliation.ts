import { fileModified, fileChanged, fileStatus, privateFileNumber } from "../file-identity.js";
import { readdirSync, statSync, type Stats, type BigIntStats } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { AuthorityDatabase } from "./authority-database.js";
import { errnoCode, fingerprintForInspectedImage, isDirectPreservedFile, readPreservedRecoveryEvidence, readTimelineAuthoritySnapshot, SafeSpanCorpusError, sameDirectoryIdentity, samePreservedFile, withPreservedAuthorityDirectory } from "./authority-doctor-reads.js";
import { isAuthoritySourceChanged, withReadonlyAuthoritySnapshot } from "./readonly-authority-snapshot.js";
import { SpanAuthorityReconciliationSchema, StorageHealthCauseSchema, type StorageHealthCause } from "../../../models/storage/storage-status.js";
import { type SpanAuthorityReadSnapshot, type SpanAuthorityRunRoot } from "./recovery-contracts.js";
import { TimelineRecordError } from "./timeline-repository.js";
import { bindErrorOrigin } from "../../../models/failures/error-origins.js";
import { visitTimelineLogSpans } from "./profile-local-databases.js";
import type { AuthorityIdentityRead, AuthorityReadIdentity, ReadinessSnapshotRequest } from "./storage-doctor-worker.js";
import { spanAuthorityFold } from "./span-stream-validation.js";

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
export function assertDirectAuthorityName(name: string) {
  if (name !== basename(name) || name === "." || name === "..") {
    throw new SafeSpanCorpusError("timeline authority must be a direct state-root file");
  }
}

export function timelineAuthorityCorpus(admission: RuntimeAdmission, authorityPath: string, busyTimeoutMs: number,
  { includeRecoveryEvidence, includeLogDiagnostics }: Readonly<{ includeRecoveryEvidence: boolean; includeLogDiagnostics: boolean }>) {
  const file = fileStatus(authorityPath);
  if (!file.isFile() || file.isSymbolicLink()) throw new SafeSpanCorpusError("timeline authority is not a regular no-follow file");
  const authority = spanAuthorityFold(false, undefined, includeLogDiagnostics);
  const snapshot = AuthorityDatabase.stopped.inspectTimelineReadOnly({ admission, path: authorityPath, visit: authority.visit, busyTimeoutMs, includeRecoveryEvidence });
  const after = fileStatus(authorityPath);
  if (file.dev !== after.dev || file.ino !== after.ino) throw new SafeSpanCorpusError("timeline authority file changed identity during inspection");
  let roots = authority.roots();
  if (includeLogDiagnostics) {
    const diagnostics = spanAuthorityFold(true, authority.reopens());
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

export function inspectPreservedDirectory<T>(databaseBytes: number, inspect: (names: readonly string[]) => T) {
  return withPreservedAuthorityDirectory(directory => {
    const inventory = observePreservedDirectory(databaseBytes);
    const value = inspect(inventory.databases);
    const revision = verifyPreservedDirectory(directory, inventory);
    return { value, revision };
  });
}

function observePreservedDirectory(databaseBytes: number) {
  const names = readdirSync(".").sort();
  if (names.length > 384) throw new SafeSpanCorpusError("preserved authority file count exceeds the inspection limit");
  const databases = names.filter((name) => /^suspect-\d{17}-[0-9a-f-]{36}\.sqlite$/u.test(name));
  if (databases.length > 128) throw new SafeSpanCorpusError("preserved authority database count exceeds the inspection limit");
  const accepted = new Set(databases.flatMap((name) => [name, `${name}-wal`, `${name}-shm`]));
  if (names.some((name) => !accepted.has(name))) throw new SafeSpanCorpusError("preserved authority directory contains an unexpected entry");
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
  for (const name of afterNames.filter((name) => !observed.has(name))) {
    const file = fileStatus(name);
    const cache = accepted.has(name) && (name.endsWith("-shm") || (name.endsWith("-wal") && privateFileNumber(file.size) === 0));
    if (!cache || !isDirectPreservedFile(file) || file.size > 64 * 1024) {
      throw new SafeSpanCorpusError("preserved authority directory changed during inspection");
    }
  }
  for (const [name, before] of observed) {
    const after = fileStatus(name);
    if (!samePreservedFile(name, before, after)) {
      throw new SafeSpanCorpusError("preserved authority file changed during inspection");
    }
  }
  return JSON.stringify([String(directory.device), String(directory.inode), ...Array.from(observed, ([name, file]) =>
    [name, String(file.dev), String(file.ino), String(file.size), ...(name.endsWith("-shm") ? [] : [String(fileModified(file)), String(fileChanged(file))])])]);
}

type TimelineRecoveryEvidence = ReturnType<typeof readTimelineAuthoritySnapshot>["recoveryEvidence"];
type PreservedRecoveryEvidence = ReturnType<typeof readPreservedRecoveryEvidence>;
type PreservedRun = PreservedRecoveryEvidence["runs"][number];
type DisplacedFinding = { state: "missing" | "restore-loss"; runId: string; possibleExternalWrite?: true };

function indexCurrentRuns(currentEvidence: NonNullable<TimelineRecoveryEvidence>) {
  return {
    retained: new Map(currentEvidence.runs.map((run) => [run.runId, run])),
    deleted: new Map(currentEvidence.deleted.map((run) => [run.runId, run])),
  };
}

function ownerCoversRun(owner: NonNullable<TimelineRecoveryEvidence>["runs"][number], run: PreservedRun): boolean {
  return owner.version >= run.version
    && run.attemptIds.every((id) => owner.attemptIds.some((attemptId) => attemptId === id))
    && run.confirmations.every((digest) => owner.confirmations.includes(digest));
}

function recordDisplacedRun(current: ReturnType<typeof indexCurrentRuns>, findings: Map<string, DisplacedFinding>, run: PreservedRun): void {
  const tombstone = current.deleted.get(run.runId);
  if (tombstone !== undefined) {
    if (tombstone.workflow !== run.workflow || tombstone.traceId !== run.traceId) {
      throw new SafeSpanCorpusError("preserved authority conflicts with a current deletion identity");
    }
    return;
  }
  const owner = current.retained.get(run.runId);
  if (owner !== undefined && (owner.workflow !== run.workflow || owner.traceId !== run.traceId)) {
    throw new SafeSpanCorpusError("preserved authority conflicts with a current run identity");
  }
  if (owner !== undefined && ownerCoversRun(owner, run)) return;
  const prior = findings.get(run.runId);
  findings.set(run.runId, { state: owner === undefined ? "missing" : "restore-loss", runId: run.runId,
    ...(run.possibleExternalWrite || prior?.possibleExternalWrite === true ? { possibleExternalWrite: true as const } : {}) });
}

export function displacedAuthorityProblems(currentEvidence: TimelineRecoveryEvidence, paths: readonly string[],
  read: (path: string) => PreservedRecoveryEvidence) {
  if (currentEvidence === undefined) throw new SafeSpanCorpusError("current recovery evidence was not inspected");
  const current = indexCurrentRuns(currentEvidence);
  const findings = new Map<string, DisplacedFinding>();
  for (const path of paths) {
    for (const run of read(path).runs) recordDisplacedRun(current, findings, run);
  }
  return [...findings.values()];
}

type SpanCorpus = Pick<ReturnType<typeof timelineAuthorityCorpus>, "roots" | "authorityContentFingerprint" | "authorityGeneration">;
type DisplacedProblems = ReturnType<typeof displacedAuthorityProblems>;
type SpanAuthorityOutcome = Readonly<{
  reconciliation: z.infer<typeof SpanAuthorityReconciliationSchema>;
  tombstoneOrdinalFindings?: SpanAuthorityReadSnapshot["tombstoneOrdinalFindings"];
  authorityIdentity?: Readonly<{ authorityGeneration: number; authorityContentFingerprint: string }>;
}>;

function spanAuthorityUnavailable(summary: string) {
  return SpanAuthorityReconciliationSchema.parse({ state: "unavailable", cause: { code: "span-authority-unavailable", summary } });
}

function spanAuthorityProblems(snapshot: SpanAuthorityReadSnapshot, displaced: DisplacedProblems) {
  const resolutions = snapshot.resolutions;
  const malformedResolutionKeys = new Set(resolutions.flatMap((resolution) =>
    resolution.state === "malformed" ? [`${resolution.table}\0${resolution.runId}`] : []));
  return snapshot.malformedRecords.length > 0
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
}

function reconciledSpanAuthority(corpus: SpanCorpus, snapshot: SpanAuthorityReadSnapshot, displaced: DisplacedProblems): SpanAuthorityOutcome {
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
  const problems = spanAuthorityProblems(snapshot, displaced);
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

export function reconcileSpanAuthority(
  authorityPath: string,
  readCorpus: () => { corpus: SpanCorpus; displaced: DisplacedProblems },
  readRuns: (roots: readonly SpanAuthorityRunRoot[]) => SpanAuthorityReadSnapshot,
): SpanAuthorityOutcome {
  let corpus: SpanCorpus, displaced: DisplacedProblems;
  try {
    ({ corpus, displaced } = readCorpus());
  } catch (error) {
    return { reconciliation: spanSourceFailure(error) };
  }
  let snapshot: SpanAuthorityReadSnapshot;
  try {
    snapshot = readRuns(corpus.roots);
  } catch (error) {
    foldedCause(error);
    return { reconciliation: spanAuthorityUnavailable(`authority ${basename(authorityPath)} could not reconcile span run IDs (${errnoCode(error)})`) };
  }
  if (snapshot.authorityGeneration !== corpus.authorityGeneration
    || snapshot.authorityContentFingerprint !== corpus.authorityContentFingerprint) {
    if (snapshot.authorityGeneration > corpus.authorityGeneration) {
      throw new StorageDoctorObservationChangedError({ cause: { initial: authorityIdentityOf(corpus), final: authorityIdentityOf(snapshot) } });
    }
    return { reconciliation: spanAuthorityUnavailable("timeline and run authority changed between read snapshots; inspect again") };
  }
  return reconciledSpanAuthority(corpus, snapshot, displaced);
}
export function authorityIdentityOf(input: AuthorityReadIdentity): AuthorityReadIdentity {
  return {
    authorityGeneration: input.authorityGeneration,
    authorityContentFingerprint: input.authorityContentFingerprint,
  };
}
export class StorageDoctorObservationChangedError extends Error {
  constructor(options: ErrorOptions) {
    super("authority changed while the storage doctor awaited external evidence; inspect again", options);
    this.name = "StorageDoctorObservationChangedError";
  }
}
bindErrorOrigin(StorageDoctorObservationChangedError, "storage-doctor-observation-changed");
export function foldedCause(error: unknown, lockedChangesObservation = true) {
  if (hasUnprovedSourceClosure(error)) throw error;
  const cause = storageHealthCauseOf(error);
  if (isAuthoritySourceChanged(error) || (lockedChangesObservation && cause.code === "authority-locked")) throw new StorageDoctorObservationChangedError({ cause: error });
  return cause;
}
export function spanSourceFailure(error: unknown) {
  foldedCause(error);
  return SpanAuthorityReconciliationSchema.parse({ state: "unavailable", cause: { code: "span-stream-invalid",
    summary: error instanceof SafeSpanCorpusError || error instanceof TimelineRecordError ? error.message : `span corpus spans could not be safely inspected (${errnoCode(error)})` } });
}

export function readIsolatedSpanCorpus({ path, preserved, busyTimeoutMs }: ReadinessSnapshotRequest, fingerprint?: ReturnType<typeof fingerprintForInspectedImage>) {
  const fold = spanAuthorityFold();
  const timeline = readTimelineAuthoritySnapshot(path, fold.visit, { busyTimeoutMs, includeRecoveryEvidence: preserved !== undefined, ...(fingerprint === undefined ? {} : { fingerprint }) });
  const displaced = preserved === undefined ? [] : displacedAuthorityProblems(timeline.recoveryEvidence, preserved,
    candidate => withReadonlyAuthoritySnapshot(candidate, readPreservedRecoveryEvidence, busyTimeoutMs));
  return { corpus: { ...timeline, roots: fold.roots() }, displaced };
}

export function sameAuthorityIdentity(left: AuthorityReadIdentity, right: AuthorityReadIdentity): boolean {
  return left.authorityGeneration === right.authorityGeneration
    && left.authorityContentFingerprint === right.authorityContentFingerprint;
}

export function inspectAuthorityIdentity(read: () => AuthorityReadIdentity): AuthorityIdentityRead {
  try {
    return { state: "available", identity: authorityIdentityOf(read()) };
  } catch (error) { return { state: "unavailable", cause: foldedCause(error, false) }; }
}

export function authorityIdentityState(read: AuthorityIdentityRead): string {
  return read.state === "available" ? "available" : read.cause.code;
}
