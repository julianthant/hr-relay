import { createHash } from "node:crypto";
import { statSync, type Stats, type BigIntStats } from "node:fs";
import { constants as systemConstants } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { LOG_DATABASE_CUTOVER_AUTHORITY_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import { TimelineEventRecordSchema, timelineAppendContent, type TimelineEventRecord } from "../../../models/events/timeline.js";
import type { DeletedRunRecord } from "../../../models/run/deleted-run.js";
import type { RunRecord } from "../../../models/run/record.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { WriteAttemptRecordSchema, type WriteAttemptRecord } from "../../../rules/write-safety/write-safety.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { fileChanged, fileModified, fileStatus, privateFileNumber } from "../file-identity.js";
import { inspectionTableNames, readIntPragma } from "./authority-connection.js";
import type { EarlierRunEvents } from "./authority-repositories.js";
import { INSPECTED_TIMELINE_KINDS, readRunPages } from "./authority-run-evidence.js";
import { readTerminalReopenEvidence } from "./terminal-reopen-authority.js";
import { inspectAuthorityReadIdentityReadOnly } from "./authority-stopped-reads.js";
import { deletedRunFromRow } from "./deleted-run-row.js";
import { AUTHORITY_APPLICATION_ID, OPENABLE_AUTHORITY_SCHEMA_VERSIONS, migrationTableNames } from "./migrations.js";
import { nativeOrdinaryRecordFromRow } from "./native-record-row.js";
import { runRecordFromRow } from "./run-record-row.js";
import { AuthoritySourceChangedError, capturePreservedAuthoritySnapshot } from "./readonly-authority-snapshot.js";
import { TimelineRecordError, timelineEventFromRow } from "./timeline-repository.js";

/** Each scan in the snapshot operation must reopen the image used to compute the fingerprint. */
export function fingerprintForInspectedImage(location: string | undefined, fingerprint: string) {
  return (database: DatabaseSync): string => {
    if (database.location() !== location) throw new AuthoritySourceChangedError();
    return fingerprint;
  };
}

export type TimelineAuthorityVisit = (record: TimelineEventRecord, earlier: EarlierRunEvents, refreshes: (runId: string) => ReturnType<typeof readTerminalReopenEvidence>) => void;
export function readTimelineAuthoritySnapshot(path: string, visit: TimelineAuthorityVisit, { busyTimeoutMs, includeRecoveryEvidence, fingerprint }: Readonly<{ busyTimeoutMs: number; includeRecoveryEvidence: boolean; fingerprint?: (database: DatabaseSync) => string }>) {
  let visited = false;
  let recoveryEvidence: Readonly<{
    runs: readonly Readonly<{ runId: RunRecord["envelope"]["runId"]; workflow: string; traceId: string; version: number;
      possibleExternalWrite: boolean; attemptIds: readonly string[]; confirmations: readonly string[] }>[];
    deleted: readonly DeletedRunRecord[]; }> | undefined;
  const identity = inspectAuthorityReadIdentityReadOnly(path, busyTimeoutMs, (database) => {
    const writeEvidence = visitStoredTimeline(database, visit);
    visited = true;
    if (includeRecoveryEvidence) recoveryEvidence = readTimelineRecovery(database, writeEvidence);
  }, fingerprint);
  if (!visited || (includeRecoveryEvidence && recoveryEvidence === undefined)) throw new Error("timeline-read-snapshot-missing");
  return { ...identity, recoveryEvidence };
}

function visitStoredTimeline(database: DatabaseSync, visit: TimelineAuthorityVisit) {
  const metrics = z.object({ largest: z.number().int().nonnegative() }).parse(
    database.prepare(`SELECT COALESCE(max(length(CAST(payload_json AS BLOB))),0) AS largest FROM run_evidence WHERE ${INSPECTED_TIMELINE_KINDS}`).get());
  if (metrics.largest > 256 * 1024) throw new TimelineRecordError("timeline-doctor-event-limit-exceeded: 262144 bytes");
  const confirmationsByRun = new Map<string, string[]>();
  const fenced = new Set<string>();
  const page = database.prepare(`SELECT * FROM run_evidence WHERE cursor > ? AND ${INSPECTED_TIMELINE_KINDS} ORDER BY cursor LIMIT 500`);
  const runPage = database.prepare(`SELECT * FROM run_evidence WHERE run_id = ? AND cursor > ? AND cursor < ?
    AND kind <> 'run.queued' AND ${INSPECTED_TIMELINE_KINDS} ORDER BY cursor LIMIT 500`);
  const earlier: EarlierRunEvents = (runId, before, each) => {
    for (let after = 0; ;) {
      const rows = runPage.all(runId, after, before);
      for (const raw of rows) {
        const record = timelineEventFromRow(raw);
        after = record.cursor;
        each(record);
      }
      if (rows.length < 500) return;
    }
  };
  for (let after = 0; ;) {
    const rows = page.all(after);
    for (const raw of rows) {
      const record = timelineEventFromRow(raw);
      after = record.cursor;
      if (record.payload.kind === "operation-confirmed" && record.scope.kind === "run") {
        const digest = createHash("sha256").update(timelineAppendContent(record)).digest("hex");
        const owned = confirmationsByRun.get(record.scope.runId) ?? [];
        owned.push(digest);
        confirmationsByRun.set(record.scope.runId, owned);
      } else if (record.payload.kind === "span" && record.payload.event.t === "transaction.fenced") fenced.add(record.payload.event.runId);
      visit(record, earlier, (runId) => readTerminalReopenEvidence(database, runId));
    }
    if (rows.length < 500) break;
  }
  return { confirmationsByRun, fenced };
}

function readTimelineRecovery(database: DatabaseSync, { confirmationsByRun, fenced }: ReturnType<typeof visitStoredTimeline>) {
  const attempts = database.prepare("SELECT * FROM write_attempts").all().map((row) =>
    WriteAttemptRecordSchema.parse(nativeOrdinaryRecordFromRow("write_attempts", row)));
  const attemptsByRun = new Map<string, WriteAttemptRecord[]>();
  for (const attempt of attempts) {
    const owned = attemptsByRun.get(attempt.runId);
    if (owned === undefined) attemptsByRun.set(attempt.runId, [attempt]);
    else owned.push(attempt);
  }
  const runs = Array.from(readRunPages(database), (raw) => {
    const run = runRecordFromRow(raw);
    const owned = attemptsByRun.get(run.envelope.runId) ?? [];
    return { runId: run.envelope.runId, workflow: run.envelope.workflow, traceId: run.envelope.traceId,
      version: run.version, possibleExternalWrite: owned.length > 0 || fenced.has(run.envelope.runId),
      attemptIds: owned.map((attempt) => attempt.writeAttemptId),
      confirmations: confirmationsByRun.get(run.envelope.runId) ?? [] };
  });
  const deleted = database.prepare("SELECT * FROM deleted_runs").all().map((row) => deletedRunFromRow(row).receipt);
  return { runs, deleted };
}

export function readPreservedRecoveryEvidence(database: DatabaseSync) {
  if (readIntPragma(database, "application_id") !== AUTHORITY_APPLICATION_ID) throw new TimelineRecordError("preserved authority is not the HR authority store");
  const version = readIntPragma(database, "user_version");
  if (!OPENABLE_AUTHORITY_SCHEMA_VERSIONS.includes(version)) throw new TimelineRecordError(`preserved authority schema ${String(version)} is not openable`);
  const names = inspectionTableNames(database), expected = [...migrationTableNames(version)].sort();
  if (names.length !== expected.length || expected.some((name, index) => names[index] !== name)) {
    throw new TimelineRecordError(`preserved authority tables do not match schema ${String(version)}`);
  }
  const byRun = (rows: readonly Readonly<{ runId: string; value: string }>[]) => {
    const owned = new Map<string, string[]>();
    for (const { runId, value } of rows) owned.set(runId, [...owned.get(runId) ?? [], value]);
    return owned;
  };
  const attempts = byRun(database.prepare("SELECT id, run_id FROM write_attempts ORDER BY id").all().map((raw) => {
    const row = z.object({ id: z.string(), run_id: z.string() }).parse(raw);
    return { runId: row.run_id, value: row.id };
  }));
  const evidence = version >= LOG_DATABASE_CUTOVER_AUTHORITY_SCHEMA_VERSION ? "run_evidence" : "timeline_events";
  const confirmations = byRun(database.prepare(`SELECT payload_json FROM ${evidence} WHERE kind='operation-confirmed' ORDER BY cursor`).all().flatMap((raw) => {
    let parsed: ReturnType<typeof TimelineEventRecordSchema.safeParse>;
    try { parsed = TimelineEventRecordSchema.safeParse(JSON.parse(z.object({ payload_json: z.string() }).parse(raw).payload_json)); }
    catch { throw new TimelineRecordError(`preserved confirmation unreadable at schema ${String(version)}`); }
    if (!parsed.success) throw new TimelineRecordError(`preserved confirmation unreadable at schema ${String(version)}`);
    const record = parsed.data;
    return record.scope.kind === "run"
      ? [{ runId: record.scope.runId, value: createHash("sha256").update(timelineAppendContent(record)).digest("hex") }] : [];
  }));
  const fenced = new Set(database.prepare(`SELECT json_extract(payload_json,'$.payload.event.runId') AS run_id FROM ${evidence} WHERE kind='transaction.fenced'`)
    .all().map((raw) => z.object({ run_id: z.string() }).parse(raw).run_id));
  const runs = database.prepare("SELECT id, workflow, trace_id, version FROM runs ORDER BY id").all().map((raw) => {
    const row = z.object({ id: RunIdSchema, workflow: z.string(), trace_id: z.string(), version: z.number().int() }).parse(raw);
    const attemptIds = attempts.get(row.id) ?? [];
    return { runId: row.id, workflow: row.workflow, traceId: row.trace_id, version: row.version,
      possibleExternalWrite: attemptIds.length > 0 || fenced.has(row.id), attemptIds, confirmations: confirmations.get(row.id) ?? [] };
  });
  return { runs };
}

export function errnoCode(error: unknown): string {
  if (typeof error !== "object" || error === null) return "unknown-error";
  const code: unknown = Reflect.get(error, "code");
  return typeof code === "string" && Object.hasOwn(systemConstants.errno, code) ? code : "unknown-error";
}

/** Only internally authored, value-free/basename-only corpus diagnostics cross the wire verbatim. */
export class SafeSpanCorpusError extends Error {}

type DirectoryIdentity = Readonly<{
  device: number | bigint;
  inode: number | bigint;
}>;

const MISSING_DIRECTORY = Symbol("missing-directory");

function inspectNoFollowDirectory(
  path: string,
  label: string,
  allowMissing = false,
): Stats | BigIntStats | typeof MISSING_DIRECTORY {
  let before: Stats | BigIntStats;
  try {
    before = fileStatus(path);
  } catch (error) {
    if (allowMissing && errnoCode(error) === "ENOENT") return MISSING_DIRECTORY;
    throw new SafeSpanCorpusError(`${label} could not be inspected (${errnoCode(error)})`, { cause: error });
  }
  if (!before.isDirectory() || before.isSymbolicLink()) {
    throw new SafeSpanCorpusError(`${label} is not a regular no-follow directory`);
  }
  return before;
}

function directoryIdentity(stat: Stats | BigIntStats): DirectoryIdentity {
  return { device: stat.dev, inode: stat.ino };
}

export function isDirectPreservedFile(file: Stats | BigIntStats): boolean {
  return file.isFile() && !file.isSymbolicLink() && privateFileNumber(file.nlink) === 1;
}
export function samePreservedFile(name: string, before: Stats | BigIntStats, after: Stats | BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && (name.endsWith("-shm") || (fileModified(before) === fileModified(after) && fileChanged(before) === fileChanged(after)));
}

export function sameDirectoryIdentity(stat: Stats | BigIntStats, expected: DirectoryIdentity): boolean {
  return stat.isDirectory() && stat.dev === expected.device && stat.ino === expected.inode;
}

function withNoFollowRelativeDirectory<T>(
  name: string,
  label: string,
  allowMissing: boolean,
  work: (identity: DirectoryIdentity) => T,
): T | undefined {
  if (name === "" || name === "." || name === ".." || name.includes(sep)) {
    throw new SafeSpanCorpusError(`${label} is not one path component`);
  }
  const before = inspectNoFollowDirectory(name, label, allowMissing);
  if (before === MISSING_DIRECTORY) return undefined;
  const expected = directoryIdentity(before);
  try {
    process.chdir(name);
  } catch (error) {
    throw new SafeSpanCorpusError(`${label} could not be entered relative to its held parent (${errnoCode(error)})`, { cause: error });
  }
  try {
    const opened = process.platform === "win32" ? statSync(".", { bigint: true }) : statSync(".");
    if (!sameDirectoryIdentity(opened, expected)) {
      throw new SafeSpanCorpusError(`${label} changed identity before enumeration`);
    }
    return work(expected);
  } finally {
    process.chdir("..");
  }
}

export function withStateRootWorkingDirectory<T>(
  trustAnchor: string,
  stateRoot: string,
  work: () => T,
): T {
  const relativeStateRoot = relative(trustAnchor, stateRoot);
  if (isAbsolute(relativeStateRoot)
    || relativeStateRoot === ".."
    || relativeStateRoot.startsWith(`..${sep}`)) {
    throw new SafeSpanCorpusError("span corpus state root is outside its configured trust anchor");
  }
  const components = relativeStateRoot === "" ? [] : relativeStateRoot.split(sep);
  const originalWorkingDirectory = process.cwd();
  const anchorBefore = inspectNoFollowDirectory(
    trustAnchor,
    `span corpus trust anchor ${basename(trustAnchor)}`,
  );
  if (anchorBefore === MISSING_DIRECTORY) throw new SafeSpanCorpusError("span corpus trust anchor unexpectedly disappeared");
  try {
    process.chdir(trustAnchor);
    if (!sameDirectoryIdentity(process.platform === "win32" ? statSync(".", { bigint: true }) : statSync("."), directoryIdentity(anchorBefore))) {
      throw new SafeSpanCorpusError(`span corpus trust anchor ${basename(trustAnchor)} changed identity before traversal`);
    }
    const descend = (index: number): T => {
      const component = components[index];
      if (component === undefined) return work();
      const label = index === components.length - 1
        ? `span corpus parent ${component}`
        : `span corpus path component ${String(index + 1)}`;
      const result = withNoFollowRelativeDirectory(
        component,
        label,
        false,
        () => descend(index + 1),
      );
      if (result === undefined) throw new SafeSpanCorpusError(`${label} unexpectedly disappeared`);
      return result;
    };
    return descend(0);
  } finally {
    process.chdir(originalWorkingDirectory);
  }
}

export function withPreservedAuthorityDirectory<T>(work: (identity: DirectoryIdentity) => T): T | undefined {
  return withNoFollowRelativeDirectory("backups", "backup directory", true, () =>
    withNoFollowRelativeDirectory("suspects", "preserved authority directory", true, work));
}

type PreservedImageScope = Readonly<{ stateRootTrustAnchor: string; stateRoot: string }>;
function startPreservedImage(admission: RuntimeAdmission,
  { stateRootTrustAnchor, stateRoot }: PreservedImageScope, name: string, signal: AbortSignal | undefined) {
  const copy: { pending?: ReturnType<typeof capturePreservedAuthoritySnapshot> } = {};
  try {
    withStateRootWorkingDirectory(stateRootTrustAnchor, stateRoot, () => withPreservedAuthorityDirectory(() => {
      const path = resolve(name);
      admission.checks.assertReadOnlyAuthorityDatabase(path);
      copy.pending = capturePreservedAuthoritySnapshot(path, signal);
      return copy;
    }) ?? copy);
  } catch (error) {
    if (copy.pending !== undefined) return copy.pending.then(() => { throw error; },
      (copyFailure: unknown) => { throw new AggregateError([error, copyFailure], "preserved-authority-traversal-failed", { cause: error }); });
    throw error;
  }
  if (copy.pending === undefined) throw new AuthoritySourceChangedError();
  return copy.pending;
}
export async function capturePreservedImages(admission: RuntimeAdmission, scope: PreservedImageScope,
  observed: Readonly<{ value: readonly string[]; revision: string }> | undefined, signal: AbortSignal | undefined) {
  if (observed === undefined) return undefined;
  const value: Awaited<ReturnType<typeof capturePreservedAuthoritySnapshot>>[] = [];
  for (const name of observed.value) value.push(await startPreservedImage(admission, scope, name, signal));
  return { value, revision: observed.revision };
}
