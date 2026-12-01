import { TimelineEventRecordSchema, TimelinePageRequestSchema, timelineAppendContent, type TimelineAppend, type TimelineEventRecord } from "../../../models/events/timeline.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { assertSameClientDebugReport, DebugAppendRefusalSchema, DebugTimelineAppendSchema, isLiveRunNote, LOG_BATCH_SIZE, type DebugAppendResult, type DebugTimelineAppend, type LogMutation } from "../events/log-mutations.js";
import { assertPredecessorLogParity, debugEventFromRow, timelineEventColumns, timelineEventFromRow } from "./timeline-repository.js";
import { existingDatabaseLocation, readIntPragma } from "./authority-connection.js";
import { requireTimelineRunOwner, runRecordFromRow } from "./run-record-row.js";
import { fileModified, fileChanged, fileStatus, sameDirectory } from "../file-identity.js";
import { windowsObserverPolicyPrelude } from "../windows-observer-policy.js";
import { posixPrivatePathRejects, privatePathRejects } from "../private-path.js";
import { AuthoritySourceClosureUnprovedError, retainAuthoritySourceClosure } from "../source-closure.js";
import { backupReadOnlyDatabase, createReadonlyAuthoritySnapshot, openReadOnlyDatabase } from "./readonly-authority-snapshot.js";
import { closeSync, lstatSync, openSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { isMainThread } from "node:worker_threads";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ProfileDatabaseBindingSchema, type ProfileDatabaseBinding } from "../../../models/profiles/profile.js";
import { requireDatabaseSourcePath } from "./recovery-admission.js";
import { outermostOperationProof } from "../configuration/credential-safe-file.js";
import { attachHistoryArchive, historyArchivePath } from "./isolated-history-store.js";
import { AUTHORITY_APPLICATION_ID, BOUND_AUTHORITY_SCHEMA_VERSIONS, CURRENT_AUTHORITY_SCHEMA_VERSION, LOG_DATABASE_CUTOVER_AUTHORITY_SCHEMA_VERSION, UNBOUND_PREDECESSOR_AUTHORITY_SCHEMA_VERSIONS, isSupportedStoppedAuthoritySchemaVersion, type BoundAuthoritySchemaVersion, type UnboundPredecessorAuthoritySchemaVersion } from "../../../models/config/authority-schema-versions.js";
export function countUcsdLoginRows(path: string): number | "unreadable" | "absent" {
  const info = fileStatus(path, true);
  if (info === undefined) return "absent";
  if (!info.isFile()) return "unreadable";
  let database: DatabaseSync | undefined;
  let result: number | "unreadable";
  let primary: { error: unknown } | undefined;
  try {
    database = new DatabaseSync(path, { readOnly: true });
    const rows = z.array(z.object({
      origin_url: z.string().optional(),
      username_value: z.string().optional(),
    })).parse(database.prepare("SELECT origin_url, username_value FROM logins").all());
    result = rows.filter((row) => isUcsdIdentity(row.origin_url) || isUcsdIdentity(row.username_value)).length;
  } catch (error) { primary = { error }; result = "unreadable"; }
  try { database?.close(); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { ...(database === undefined ? {} : { database }) }); }
  return result;

}

export function countProfileCredentialLoginRows(paths: readonly string[]): number | "unreadable" | "absent" {
  if (paths.length === 0) return "absent";
  let rows = 0;
  let sawFile = false;
  for (const path of paths) {
    const count = countUcsdLoginRows(path);
    if (count === "unreadable") return "unreadable";
    if (count === "absent") continue;
    sawFile = true;
    rows += count;
  }
  return sawFile ? rows : "absent";
}

function isUcsdIdentity(value: string | undefined): boolean {
  if (value === undefined) return false;
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === "ucsd.edu" || host.endsWith(".ucsd.edu");
  } catch {
    const text = value.toLowerCase();
    return text.endsWith("@ucsd.edu") || text.endsWith(".ucsd.edu");
  }
}


export function readProfileDatabaseBinding(path: string):
  { readonly schemaVersion: UnboundPredecessorAuthoritySchemaVersion; readonly state: "unbound" } | { readonly schemaVersion: BoundAuthoritySchemaVersion; readonly state: "bound"; readonly binding: ProfileDatabaseBinding } {
  const snapshot = captureProfileDatabaseBinding(path);
  const failures: unknown[] = [];
  try { snapshot.assertUnchanged(); } catch (error) { failures.push(error); }
  if (failures.some(error => error instanceof AuthoritySourceClosureUnprovedError)) throw retainAuthoritySourceClosure(failures, { snapshot });
  try { snapshot.dispose(); }
  catch (error) { throw retainAuthoritySourceClosure([...failures, error], { snapshot }); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "profile-database-binding-read-failed", { cause: failures[0] });
  return snapshot.binding;
}

function captureProfileDatabaseBinding(path: string) {
  requireDatabaseSourcePath(path);
  const before = fileStatus(path, true);
  if (before === undefined) throw new Error("profile-database-binding-required");
  if (!before.isFile() || (before.nlink !== 1 && before.nlink !== 1n) || privatePathRejects(path, before, "group-write")) throw new Error("profile-database-identity-invalid");
  const snapshot = createReadonlyAuthoritySnapshot(path);
  const failures: unknown[] = [];
  try {
    const binding = readProfileDatabaseBindingCopy(snapshot.path);
    const assertUnchanged = () => {
      snapshot.assertUnchanged();
      const after = fileStatus(path);
      // An owner image is one point in time, so only the file identity must hold.
      const contentChanged = snapshot.pointInTime !== true && (before.size !== after.size || fileModified(before) !== fileModified(after) || fileChanged(before) !== fileChanged(after));
      if (before.dev !== after.dev || before.ino !== after.ino || contentChanged || (after.nlink !== 1 && after.nlink !== 1n)) throw new Error("profile-database-identity-changed");
    };
    assertUnchanged();
    return Object.freeze({ binding, path: snapshot.path, assertUnchanged, dispose: snapshot.dispose });
  } catch (error) {
    failures.push(error);
    if (error instanceof AuthoritySourceClosureUnprovedError) throw retainAuthoritySourceClosure(failures, { snapshot });
    try { snapshot.assertUnchanged(); } catch (validation) { failures.push(validation); }
    if (failures.some(failure => failure instanceof AuthoritySourceClosureUnprovedError)) throw retainAuthoritySourceClosure(failures, { snapshot });
    try { snapshot.dispose(); }
    catch (cleanup) { throw retainAuthoritySourceClosure([...failures, cleanup], { snapshot }); }
  }
  if (failures.length === 1) throw failures[0];
  throw new AggregateError(failures, "profile-database-binding-read-failed", { cause: failures[0] });
}

export function captureCanonicalProfileBinding(path: string, expected: ProfileDatabaseBinding) {
  const snapshot = captureProfileDatabaseBinding(path);
  const failures: unknown[] = [];
  try {
    assertProfileBindingMatches(snapshot.binding, expected);
    return Object.freeze({ assertUnchanged: snapshot.assertUnchanged, dispose: snapshot.dispose });
  } catch (error) {
    failures.push(error);
    if (error instanceof AuthoritySourceClosureUnprovedError) throw retainAuthoritySourceClosure(failures, { snapshot });
    try { snapshot.assertUnchanged(); } catch (validation) { failures.push(validation); }
    if (failures.some(failure => failure instanceof AuthoritySourceClosureUnprovedError)) throw retainAuthoritySourceClosure(failures, { snapshot });
    try { snapshot.dispose(); }
    catch (cleanup) { throw retainAuthoritySourceClosure([...failures, cleanup], { snapshot }); }
  }
  if (failures.length === 1) throw failures[0];
  throw new AggregateError(failures, "profile-database-binding-read-failed", { cause: failures[0] });
}

function readProfileDatabaseBindingCopy(path: string):
  { readonly schemaVersion: UnboundPredecessorAuthoritySchemaVersion; readonly state: "unbound" } | { readonly schemaVersion: BoundAuthoritySchemaVersion; readonly state: "bound"; readonly binding: ProfileDatabaseBinding } {
  requireDatabaseSourcePath(path);
  const before = fileStatus(path, true);
  if (before === undefined) throw new Error("profile-database-binding-required");
  if (!before.isFile() || (before.nlink !== 1 && before.nlink !== 1n) || privatePathRejects(path, before, "group-write")) throw new Error("profile-database-identity-invalid");
  const database = new DatabaseSync(path, { readOnly: true });
  const read = (): ReturnType<typeof readProfileDatabaseBindingCopy> => {
    const version = database.prepare("PRAGMA user_version").get();
    const application = database.prepare("PRAGMA application_id").get();
    if ((version?.user_version !== CURRENT_AUTHORITY_SCHEMA_VERSION && (typeof version?.user_version !== "number" || !isSupportedStoppedAuthoritySchemaVersion(version.user_version)))
      || application?.application_id !== AUTHORITY_APPLICATION_ID) throw new Error("profile-database-schema-mismatch");
    const boundVersion = z.literal(BOUND_AUTHORITY_SCHEMA_VERSIONS).safeParse(version.user_version);
    const binding = boundVersion.success ? ProfileDatabaseBindingSchema.parse(database.prepare("SELECT installation_id AS installationId,profile_id AS profileId FROM database_states WHERE id=1").get()) : undefined;
    const after = fileStatus(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || fileModified(before) !== fileModified(after)
      || fileChanged(before) !== fileChanged(after) || (after.nlink !== 1 && after.nlink !== 1n)) throw new Error("profile-database-identity-changed");
    if (binding === undefined) {
      if (typeof version.user_version !== "number" || !isSupportedStoppedAuthoritySchemaVersion(version.user_version) || version.user_version >= 7) throw new Error("profile-database-schema-mismatch");
      return { schemaVersion: z.literal(UNBOUND_PREDECESSOR_AUTHORITY_SCHEMA_VERSIONS).parse(version.user_version), state: "unbound" };
    }
    return { schemaVersion: z.literal(BOUND_AUTHORITY_SCHEMA_VERSIONS).parse(version.user_version), state: "bound", binding };
  };
  let result: ReturnType<typeof readProfileDatabaseBindingCopy> | undefined;
  let primary: { error: unknown } | undefined;
  try { result = read(); } catch (error) { primary = { error }; }
  try { database.close(); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { database }); }
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new Error("profile-database-binding-result-missing");
  return result;
}

export function assertCanonicalProfileBinding(path: string, expected: ProfileDatabaseBinding): void {
  assertProfileBindingMatches(readProfileDatabaseBinding(path), expected);
}

function assertProfileBindingMatches(actual: ReturnType<typeof readProfileDatabaseBinding>, expected: ProfileDatabaseBinding): void {
  if (actual.state !== "bound") throw new Error("profile-database-binding-required");
  if (actual.binding.installationId !== expected.installationId || actual.binding.profileId !== expected.profileId) throw new Error("profile-database-binding-mismatch");
}

export function assertProfileRestoreDatabaseBinding(path: string, expected: ProfileDatabaseBinding): void {
  assertCanonicalProfileBinding(path, expected);
}

// Source SQLite descriptors belong to the observer process, never a live writer process.
const liveBindingScript = `
const { DatabaseSync } = require("node:sqlite");
const { constants, openSync, closeSync, lstatSync, fstatSync, readSync } = require("node:fs");
const { dirname } = require("node:path");
const [path, expected, schema, application] = process.argv.slice(1);
${process.platform === "win32" ? "" : `const privatePathRejects = ${posixPrivatePathRejects.toString()};`}
const identity = stats => [stats.dev, stats.ino, stats.mode, stats.uid, stats.nlink].join(":");
const inspect = file => {
  const stats = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stats === undefined) return undefined;
  if (!stats.isFile() || stats.nlink !== 1n || privatePathRejects(file, stats, "group-write")) throw new Error("profile-database-identity-invalid");
  return stats;
};
const checkWalHeader = (file, stats) => {
  if (stats.size === 0n) return;
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (identity(fstatSync(descriptor, { bigint: true })) !== identity(stats)) throw new Error("profile-database-identity-changed");
    const header = Buffer.alloc(32);
    if (readSync(descriptor, header, 0, header.length, 0) !== header.length) throw new Error("profile-database-companion-malformed");
    const magic = header.readUInt32BE(0), version = header.readUInt32BE(4), pageSize = header.readUInt32BE(8);
    if ((magic !== 0x377f0682 && magic !== 0x377f0683) || version !== 3007000
      || pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) throw new Error("profile-database-companion-malformed");
    let first = 0, second = 0;
    const word = offset => magic === 0x377f0682 ? header.readUInt32LE(offset) : header.readUInt32BE(offset);
    for (let offset = 0; offset < 24; offset += 8) {
      first = (first + word(offset) + second) >>> 0;
      second = (second + word(offset + 4) + first) >>> 0;
    }
    if (header.readUInt32BE(24) !== first || header.readUInt32BE(28) !== second) throw new Error("profile-database-companion-malformed");
    const current = inspect(file);
    if (current === undefined || identity(current) !== identity(stats)) throw new Error("profile-database-identity-changed");
  } finally { closeSync(descriptor); }
};
const check = descriptor => {
  let ancestor = dirname(path);
  for (;;) {
    ${process.platform === "win32" ? 'const info = lstatSync(ancestor, { bigint: true }); if (!info.isDirectory() || privatePathRejects(ancestor, info, "ancestor"))' : "if (!lstatSync(ancestor).isDirectory())"} throw new Error("profile-database-identity-invalid");
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const main = inspect(path);
  if (main === undefined) throw new Error("profile-database-binding-required");
  if (identity(main) !== expected || descriptor !== undefined && identity(fstatSync(descriptor, { bigint: true })) !== expected)
    throw new Error("profile-database-identity-changed");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const companion = inspect(path + suffix);
    if (suffix === "-wal" && companion !== undefined) checkWalHeader(path + suffix, companion);
    if (suffix === "-journal" && companion !== undefined && companion.size > 0n) throw new Error("authority-readonly-source-journal-unsettled");
  }
};
let descriptor, database, result;
try {
  try {
    check();
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    check(descriptor);
    database = new DatabaseSync(path, { readOnly: true, allowExtension: false, defensive: true, timeout: 250 });
    database.exec("PRAGMA query_only=ON; BEGIN");
    const version = database.prepare("PRAGMA user_version").get().user_version;
    const app = database.prepare("PRAGMA application_id").get().application_id;
    if (version !== Number(schema) || app !== Number(application)) throw new Error("profile-database-schema-mismatch");
    const binding = database.prepare("SELECT installation_id AS installationId,profile_id AS profileId FROM database_states WHERE id=1").get();
    database.exec("COMMIT");
    check(descriptor);
    result = { state: "bound", binding };
  } finally {
    try { database?.close(); }
    finally { if (descriptor !== undefined) closeSync(descriptor); }
  }
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stdout.write(JSON.stringify({ state: "refused", message: error.message }));
  process.exitCode = 1;
}
`;

export function assertLiveProfileDatabaseBinding(path: string, expected: ProfileDatabaseBinding): void {
  requireDatabaseSourcePath(path);
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (before === undefined) throw new Error("profile-database-binding-required");
  if (!before.isFile() || before.nlink !== 1n || privatePathRejects(path, before, "group-write")) throw new Error("profile-database-identity-invalid");
  const identity = (stats: BigIntStats) => [stats.dev, stats.ino, stats.mode, stats.uid, stats.nlink].join(":");
  const witness = identity(before);
  const proof = outermostOperationProof();
  const proofKey = `live-binding:${path}:${expected.installationId}:${expected.profileId}`;
  const proofWitness = `${witness}:${before.size}:${before.mtimeNs}`;
  if (proof?.slots.get(proofKey) === proofWitness) return;
  const observed = spawnSync(process.execPath, ["--input-type=commonjs", "-e", process.platform === "win32" ? windowsObserverPolicyPrelude("binding") + liveBindingScript : liveBindingScript, path, witness,
    String(CURRENT_AUTHORITY_SCHEMA_VERSION), String(AUTHORITY_APPLICATION_ID)],
  { encoding: "utf8", maxBuffer: 64 * 1024, env: workerBootstrapEnvironment() });
  if (observed.error !== undefined || observed.signal !== null) throw new Error("profile-database-observation-failed", {
    cause: observed.error ?? { status: observed.status, signal: observed.signal },
  });
  if (observed.status !== 0) {
    const refusal = z.strictObject({ state: z.literal("refused"), message: z.string() }).parse(JSON.parse(observed.stdout));
    throw new Error(refusal.message);
  }
  const result = z.strictObject({ state: z.literal("bound"), binding: ProfileDatabaseBindingSchema }).parse(JSON.parse(observed.stdout));
  requireDatabaseSourcePath(path);
  const after = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (after === undefined || identity(after) !== witness) throw new Error("profile-database-identity-changed");
  if (result.binding.installationId !== expected.installationId || result.binding.profileId !== expected.profileId) throw new Error("profile-database-binding-mismatch");
  if (`${identity(after)}:${after.size}:${after.mtimeNs}` === proofWitness) proof?.slots.set(proofKey, proofWitness);
}

const bindingSchema = z.strictObject({ installation_id: z.uuid(), profile_id: z.uuid() });
const rowKeySchema = z.strictObject({ cursor: z.number().int().positive(), id: z.uuid(), payload_json: z.string() });
const pragmaInteger = (db: DatabaseSync, name: "application_id" | "user_version" | "synchronous" | "secure_delete") =>
  z.object({ [name]: z.number().int() }).parse(db.prepare(`PRAGMA ${name}`).get())[name];
const journalMode = (db: DatabaseSync, set = false) => z.strictObject({ journal_mode: z.string() })
  .parse(db.prepare(set ? "PRAGMA journal_mode=WAL" : "PRAGMA journal_mode").get()).journal_mode;

const commonColumns = `
  cursor INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, workflow TEXT, run_id TEXT, worker_id TEXT,
  occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL, retention_date TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
`;
const logPosition = `
  CREATE TABLE log_position (
    id INTEGER PRIMARY KEY CHECK(id=1), cursor INTEGER NOT NULL CHECK(cursor>=0), history TEXT NOT NULL
  ) STRICT;
`;
const timelineNoteIndex = `
  CREATE VIRTUAL TABLE timeline_notes_fts USING fts5(message, tokenize='trigram');
  INSERT INTO timeline_notes_fts(timeline_notes_fts,rank) VALUES('secure-delete',1);
  INSERT INTO timeline_notes_fts(rowid,message)
    SELECT cursor,json_extract(payload_json,'$.payload.note.message') FROM timeline_events
    WHERE kind='note' AND json_extract(payload_json,'$.payload.note.level')='step';
  CREATE TRIGGER timeline_notes_fts_insert AFTER INSERT ON timeline_events
  WHEN NEW.kind='note' AND json_extract(NEW.payload_json,'$.payload.note.level')='step'
  BEGIN
    INSERT INTO timeline_notes_fts(rowid,message)
    VALUES(NEW.cursor,json_extract(NEW.payload_json,'$.payload.note.message'));
  END;
  CREATE TRIGGER timeline_notes_fts_delete AFTER DELETE ON timeline_events
  WHEN OLD.kind='note' AND json_extract(OLD.payload_json,'$.payload.note.level')='step'
  BEGIN DELETE FROM timeline_notes_fts WHERE rowid=OLD.cursor; END;
`;
const activityTimingPredicate = (row: "event" | "NEW" | "OLD") =>
  `(${row}.kind='run.queued' OR (${row}.kind='span.ended' AND json_extract(${row}.payload_json,'$.payload.event.kind')='run'))`;

const timeline = {
  file: "timeline.db", table: "timeline_events", applicationId: 0x524c544c, read: timelineEventFromRow,
  migrations: [`
    CREATE TABLE timeline_events (${commonColumns},
      kind TEXT NOT NULL CHECK(kind <> 'operation-confirmed'),
      retention_class TEXT NOT NULL CHECK(retention_class IN ('ordinary','protected')),
      operation_id TEXT CHECK(operation_id IS NULL), operation_generation INTEGER CHECK(operation_generation IS NULL),
      confirmed_at TEXT CHECK(confirmed_at IS NULL), system TEXT CHECK(system IS NULL)
    ) STRICT;
    CREATE INDEX timeline_events_run_idx ON timeline_events(run_id, cursor);
    CREATE VIRTUAL TABLE timeline_notes_fts USING fts5(message);
    INSERT INTO timeline_notes_fts(timeline_notes_fts,rank) VALUES('secure-delete',1);
    CREATE TRIGGER timeline_notes_fts_insert AFTER INSERT ON timeline_events
    WHEN NEW.kind='note' AND json_extract(NEW.payload_json,'$.payload.note.level')='step'
    BEGIN
      INSERT INTO timeline_notes_fts(rowid,message)
      VALUES(NEW.cursor,json_extract(NEW.payload_json,'$.payload.note.message'));
    END;
    CREATE TRIGGER timeline_notes_fts_delete AFTER DELETE ON timeline_events
    WHEN OLD.kind='note' AND json_extract(OLD.payload_json,'$.payload.note.level')='step'
    BEGIN DELETE FROM timeline_notes_fts WHERE rowid=OLD.cursor; END;
  `, `
    DROP TRIGGER timeline_notes_fts_insert;
    DROP TRIGGER timeline_notes_fts_delete;
    DROP TABLE timeline_notes_fts;
    ${timelineNoteIndex}
    ${logPosition}
    INSERT INTO log_position SELECT 1,coalesce(max(cursor),0),'' FROM timeline_events;
  `, `
    CREATE TABLE activity_timing_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL CHECK(revision>=0)) STRICT;
    INSERT INTO activity_timing_revision VALUES(1,0);
    CREATE TRIGGER activity_timing_insert AFTER INSERT ON timeline_events WHEN ${activityTimingPredicate("NEW")}
    BEGIN UPDATE activity_timing_revision SET revision=revision+1 WHERE id=1; END;
    CREATE TRIGGER activity_timing_delete AFTER DELETE ON timeline_events WHEN ${activityTimingPredicate("OLD")}
    BEGIN UPDATE activity_timing_revision SET revision=revision+1 WHERE id=1; END;
  `, `
    ALTER TABLE log_position ADD COLUMN removal_revision INTEGER NOT NULL DEFAULT 0 CHECK(removal_revision>=0);
    CREATE TRIGGER timeline_events_removal AFTER DELETE ON timeline_events
    BEGIN UPDATE log_position SET removal_revision=removal_revision+1 WHERE id=1; END;
  `, `
    ALTER TABLE log_position ADD COLUMN history_through INTEGER NOT NULL DEFAULT 0 CHECK(history_through>=0);
  `],
  bind: (record: TimelineEventRecord) => timelineEventColumns(record),
};
const dashboard = {
  file: "dashboard.db", table: "debug_events", applicationId: 0x524c444c, read: debugEventFromRow,
  migrations: [`
    CREATE TABLE debug_events (${commonColumns}, pinned INTEGER NOT NULL CHECK(pinned IN (0,1))) STRICT;
    CREATE INDEX debug_events_retention_idx ON debug_events(retention_date) WHERE pinned=0;
    CREATE INDEX debug_events_run_idx ON debug_events(run_id, cursor);
  `, `
    ${logPosition}
    INSERT INTO log_position SELECT 1,coalesce(max(cursor),0),'' FROM debug_events;
  `],
  bind: (record: TimelineEventRecord) => {
    if (record.payload.kind !== "debug") throw new Error("log-dashboard-kind-mismatch");
    return { cursor: record.cursor, id: record.eventId, workflow: record.workflow ?? null,
      run_id: record.scope.kind === "run" ? record.scope.runId : null, worker_id: record.scope.kind === "worker" ? record.scope.workerId : null,
      occurred_at: record.occurredAt, recorded_at: record.recordedAt, retention_date: record.retentionDate,
      pinned: record.payload.event.pinned ? 1 : 0, payload_json: canonicalJsonStringify(record) };
  },
};

function validateFile(path: string, required: boolean): boolean {
  const stat = fileStatus(path, true);
  if (stat === undefined && !required) return false;
  if (!stat?.isFile() || BigInt(stat.nlink) !== 1n || privatePathRejects(path, stat, "owner")) {
    throw new Error("log-database-file-unsafe");
  }
  return true;
}

function inTransaction<T>(db: DatabaseSync, begin: "BEGIN" | "BEGIN IMMEDIATE", work: () => T): T {
  db.exec(begin);
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); }
    catch (rollback) { throw new AggregateError([error, rollback], "log-database-rollback-failed", { cause: rollback }); }
    throw error;
  }
}

function assertLogOwner(db: DatabaseSync, binding: z.infer<typeof bindingSchema>): void {
  const [owner, ...duplicates] = db.prepare("SELECT installation_id, profile_id FROM log_owner").all();
  const actual = bindingSchema.parse(owner);
  if (duplicates.length || actual.installation_id !== binding.installation_id || actual.profile_id !== binding.profile_id) {
    throw new Error("log-database-owner-mismatch");
  }
}

function openLogReader(root: string, binding: ProfileDatabaseBinding, spec: typeof timeline | typeof dashboard, timeout: number) {
  const path = join(root, spec.file);
  const assertPrivateFiles = () => {
    validateFile(path, true);
    for (const suffix of ["-wal", "-shm", "-journal"]) validateFile(path + suffix, false);
    const { dev, ino } = fileStatus(path);
    return { device: dev, inode: ino };
  };
  const admitted = assertPrivateFiles();
  const assertSource = () => {
    if (!sameDirectory(admitted, assertPrivateFiles())) throw new Error("log-database-source-changed");
  };
  const db = openReadOnlyDatabase(path, timeout);
  try {
    if (pragmaInteger(db, "application_id") !== spec.applicationId || pragmaInteger(db, "user_version") !== spec.migrations.length) {
      throw new Error("log-database-version-mismatch");
    }
    if (journalMode(db) !== "wal") throw new Error("log-database-wal-unavailable");
    assertLogOwner(db, { installation_id: binding.installationId, profile_id: binding.profileId });
    assertSource();
    const position = db.prepare("SELECT cursor FROM log_position WHERE id=1");
    const withReadSnapshot = <T>(read: () => T): T => {
      if (db.isTransaction) return read();
      assertSource();
      const result = inTransaction(db, "BEGIN", read);
      assertSource();
      return result;
    };
    return {
      db, withReadSnapshot,
      highWaterMark: () => withReadSnapshot(() => LogPositionSchema.parse(position.get()).cursor),
      page: (input: z.input<typeof TimelinePageRequestSchema>) => {
        const request = TimelinePageRequestSchema.parse(input);
        if (spec === dashboard && request.spanTypes !== undefined) throw new Error("debug-page-span-types-unsupported");
        const predicates = ["cursor > ?"];
        const args: (string | number)[] = [request.after];
        if (request.through !== undefined) { predicates.push("cursor <= ?"); args.push(request.through); }
        if (request.runId !== undefined) { predicates.push("run_id = ?"); args.push(request.runId); }
        if (request.workflow !== undefined) { predicates.push("workflow = ?"); args.push(request.workflow); }
        if (request.spanTypes !== undefined) {
          predicates.push(`kind IN (${request.spanTypes.map(() => "?").join(",")})`);
          args.push(...request.spanTypes);
        }
        return withReadSnapshot(() => db.prepare(`SELECT * FROM ${spec.table} WHERE ${predicates.join(" AND ")} ORDER BY cursor LIMIT ?`)
          .all(...args, request.limit).map(spec.read));
      },
      close: () => db.close(), inTransaction: () => db.isTransaction,
    };
  } catch (error) { db.close(); throw error; }
}

const LogPositionSchema = z.strictObject({ cursor: z.number().int().nonnegative() });
const LogRevisionSchema = z.strictObject({ revision: z.number().int().nonnegative() });

export function openTimelineLogReader(root: string, binding: ProfileDatabaseBinding, timeout: number) {
  const { db, ...reader } = openLogReader(root, binding, timeline, timeout);
  return { ...reader,
    revision: () => reader.withReadSnapshot(() => ({
      dataVersion: readIntPragma(db, "data_version"),
      removals: LogRevisionSchema.parse(db.prepare("SELECT removal_revision AS revision FROM log_position WHERE id=1").get()).revision,
    })),
    activityTimingRevision: () => reader.withReadSnapshot(() => LogRevisionSchema
      .parse(db.prepare("SELECT revision FROM activity_timing_revision WHERE id=1").get()).revision),
    runTimingRows: (runIds: readonly string[]) => reader.withReadSnapshot(() => db.prepare(`
      SELECT event.* FROM json_each(?) selection JOIN timeline_events event ON event.run_id=selection.value
      WHERE ${activityTimingPredicate("event")}
      ORDER BY event.cursor`).all(JSON.stringify(runIds)).map(timelineEventFromRow)),
    stepNoteKeys: (runId: string) => reader.withReadSnapshot(() => db.prepare(`
      SELECT cursor,id FROM timeline_events WHERE run_id=? AND kind='note'
      AND json_extract(payload_json,'$.payload.note.level')='step' ORDER BY cursor`).all(runId)
      .map(row => rowKeySchema.pick({ cursor: true, id: true }).parse(row))),
    searchStepNotes(query: string, runId?: string): readonly TimelineEventRecord[] {
      const text = z.string().trim().max(256).parse(query);
      if (text === "") return [];
      const scope = runId === undefined ? "" : " AND event.run_id=?";
      const args = runId === undefined ? [] : [runId];
      return reader.withReadSnapshot(() => {
        const rows = [...text].length >= 3
          ? db.prepare(`SELECT event.* FROM timeline_notes_fts JOIN timeline_events event ON event.cursor=timeline_notes_fts.rowid
            WHERE timeline_notes_fts MATCH ?${scope} ORDER BY event.cursor`).all(`"${text.replaceAll('"', '""')}"`, ...args)
          : db.prepare(`SELECT event.* FROM timeline_events event WHERE event.kind='note'
            AND json_extract(event.payload_json,'$.payload.note.level')='step'${scope} ORDER BY event.cursor`).all(...args);
        const needle = text.toLocaleLowerCase("en");
        return rows.map(timelineEventFromRow).filter(record => record.payload.kind === "note"
          && record.payload.note.message.toLocaleLowerCase("en").includes(needle));
      });
    },
  };
}

export function openDashboardLogReader(root: string, binding: ProfileDatabaseBinding, timeout: number) {
  const { db: _db, ...reader } = openLogReader(root, binding, dashboard, timeout);
  return reader;
}

function openSidecar(root: string, spec: typeof timeline | typeof dashboard, binding: z.infer<typeof bindingSchema>) {
  const path = join(root, spec.file);
  const present = validateFile(path, false);
  for (const suffix of ["-wal", "-shm", "-journal"]) validateFile(path + suffix, false);
  let version = 0;
  let empty = true;
  if (present) {
    using existing = openReadOnlyDatabase(path, 5000);
    const applicationId = pragmaInteger(existing, "application_id");
    version = pragmaInteger(existing, "user_version");
    empty = version === 0 && applicationId === 0
      && existing.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get() === undefined;
    if ((!empty && (applicationId !== spec.applicationId || version < 1)) || version > spec.migrations.length) {
      throw new Error("log-database-version-mismatch");
    }
    if (!empty) assertLogOwner(existing, binding);
  } else closeSync(openSync(path, "wx", 0o600));
  const db = new DatabaseSync(existingDatabaseLocation(path), { timeout: 5000, enableDoubleQuotedStringLiterals: false, allowExtension: false });
  try {
    if (journalMode(db, true) !== "wal") throw new Error("log-database-wal-unavailable");
    db.exec("PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON");
    if (version < spec.migrations.length) {
      inTransaction(db, "BEGIN IMMEDIATE", () => {
        if (empty) {
          db.exec(`PRAGMA application_id=${spec.applicationId};
            CREATE TABLE log_owner (installation_id TEXT NOT NULL, profile_id TEXT NOT NULL) STRICT`);
          db.prepare("INSERT INTO log_owner VALUES (?,?)").run(binding.installation_id, binding.profile_id);
        }
        for (const [index, sql] of spec.migrations.entries()) {
          if (index < version) continue;
          db.exec(sql);
          db.exec(`PRAGMA user_version=${index + 1}`);
        }
      });
    }
    const selectKey = db.prepare(`SELECT cursor,id,payload_json FROM ${spec.table} WHERE cursor=?`);
    const remove = db.prepare(`DELETE FROM ${spec.table} WHERE cursor=?`);
    const removeRun = db.prepare(`DELETE FROM ${spec.table} WHERE run_id=?`);
    const table = spec.table;
    let insert: ReturnType<DatabaseSync["prepare"]> | undefined;
    const append = (record: TimelineEventRecord, payload: unknown) => {
      const values = { ...spec.bind(record), payload_json: z.string().parse(payload) };
      const raw = selectKey.get(record.cursor);
      if (raw !== undefined) {
        const existing = rowKeySchema.parse(raw);
        if (existing.id !== record.eventId || existing.payload_json !== values.payload_json) {
          throw new Error("log-database-row-collision");
        }
        return;
      }
      const columns = Object.keys(values);
      insert ??= db.prepare(`INSERT INTO ${table}(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
      insert.run(...Object.values(values));
    };
    return { db, table, append, remove, removeRun, read: spec.read,
      byId: db.prepare(`SELECT * FROM ${table} WHERE id=?`),
      keys: db.prepare(`SELECT cursor,id,payload_json FROM ${table} ORDER BY cursor`),
      clear: db.prepare(`DELETE FROM ${table}`),
      position: db.prepare("SELECT cursor,history FROM log_position WHERE id=1"),
      reset: db.prepare("UPDATE log_position SET cursor=0,history=? WHERE id=1"),
      advance: db.prepare("UPDATE log_position SET cursor=max(cursor,?) WHERE id=1"),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

const LogStateSchema = z.strictObject({ cursor: z.number().int().nonnegative(), history: z.string() });
const HistoryThroughSchema = z.strictObject({ history_through: z.number().int().nonnegative() });
const DataVersionSchema = z.object({ data_version: z.number().int() });
const DebugBytesRowSchema = z.object({ bytes: z.number().int(), data_version: z.number().int() }).optional();
const DebugBytesSchema = z.strictObject({ bytes: z.number().int().nonnegative() });
const LiveRunSchema = z.strictObject({ id: z.string() });
const DEBUG_BYTE_BUDGET = 250 * 1024 * 1024;

type Sidecar = ReturnType<typeof openSidecar>;

function unpinnedDebugBytes(db: DatabaseSync): number {
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS debug_event_bytes(
    id INTEGER PRIMARY KEY CHECK(id=1), bytes INTEGER NOT NULL, data_version INTEGER NOT NULL);
    CREATE TEMP TRIGGER IF NOT EXISTS debug_event_bytes_insert AFTER INSERT ON main.debug_events WHEN NEW.pinned=0 BEGIN
      UPDATE debug_event_bytes SET bytes=bytes+length(CAST(NEW.payload_json AS BLOB)) WHERE id=1; END;
    CREATE TEMP TRIGGER IF NOT EXISTS debug_event_bytes_delete AFTER DELETE ON main.debug_events WHEN OLD.pinned=0 BEGIN
      UPDATE debug_event_bytes SET bytes=bytes-length(CAST(OLD.payload_json AS BLOB)) WHERE id=1; END;`);
  const version = DataVersionSchema.parse(db.prepare("PRAGMA data_version").get()).data_version;
  const row = DebugBytesRowSchema.parse(db.prepare("SELECT bytes,data_version FROM debug_event_bytes WHERE id=1").get());
  if (row !== undefined && row.data_version === version) return row.bytes;
  const { bytes } = DebugBytesSchema.parse(db.prepare(
    "SELECT COALESCE(SUM(length(CAST(payload_json AS BLOB))),0) AS bytes FROM debug_events WHERE pinned=0").get());
  db.prepare("INSERT INTO debug_event_bytes(id,bytes,data_version) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET bytes=excluded.bytes,data_version=excluded.data_version").run(bytes, version);
  return bytes;
}

/** Appends a record at the next log cursor; an exact retry of a stored event id returns it, a different one refuses. */
function appendNext(sidecar: Sidecar, record: TimelineAppend): Readonly<{ state: "inserted" | "existing"; record: TimelineEventRecord }> {
  const existing = sidecar.byId.get(record.eventId);
  if (existing !== undefined) {
    const stored = sidecar.read(existing);
    if (timelineAppendContent(stored) !== canonicalJsonStringify(record)) throw new Error("timeline-event-identity-conflict");
    return { state: "existing", record: stored };
  }
  const { cursor } = LogStateSchema.parse(sidecar.position.get());
  const stored = TimelineEventRecordSchema.parse({ ...record, cursor: cursor + 1 });
  const payload = canonicalJsonStringify(stored);
  sidecar.append(stored, payload);
  sidecar.advance.run(stored.cursor);
  return { state: "inserted", record: stored };
}

/** The predecessor's log rows, copied once into the log files and proved there before migration 57 drops them from `state.db`. */
export function adoptPredecessorLogs(state: DatabaseSync, root: string): void {
  const binding = bindingSchema.parse(state.prepare("SELECT installation_id,profile_id FROM database_states WHERE id=1").get());
  const archivePath = historyArchivePath(root);
  let offset = 0;
  if (fileStatus(archivePath, true) !== undefined) {
    using archive = openReadOnlyDatabase(archivePath, 5000);
    offset = LogPositionSchema.parse(archive.prepare("SELECT coalesce(max(cursor),0) AS cursor FROM timeline_events").get()).cursor;
  }
  const sidecars: Sidecar[] = [];
  try {
    sidecars.push(openSidecar(root, timeline, binding), openSidecar(root, dashboard, binding));
    for (const sidecar of sidecars) {
      const isTimeline = sidecar.table === "timeline_events";
      const cursorOffset = isTimeline ? offset : 0;
      const source = isTimeline ? "SELECT * FROM main.timeline_events WHERE kind<>'operation-confirmed' ORDER BY cursor"
        : "SELECT * FROM main.debug_events ORDER BY cursor";
      const sequence = LogPositionSchema.parse(state.prepare("SELECT coalesce((SELECT seq FROM main.sqlite_sequence WHERE name=?),0) AS cursor")
        .get(sidecar.table)).cursor;
      inTransaction(sidecar.db, "BEGIN IMMEDIATE", () => {
        for (const raw of state.prepare(source).iterate()) {
          const record = sidecar.read(raw);
          const mirrored = sidecar.byId.get(record.eventId);
          if (mirrored !== undefined) {
            if (timelineAppendContent(sidecar.read(mirrored)) !== timelineAppendContent(record)) throw new Error("log-database-migration-mismatch");
            continue;
          }
          const stored = TimelineEventRecordSchema.parse({ ...record, cursor: record.cursor + cursorOffset });
          sidecar.append(stored, canonicalJsonStringify(stored));
        }
        sidecar.advance.run(sequence + cursorOffset);
        if (isTimeline) sidecar.db.prepare("UPDATE log_position SET history_through=? WHERE id=1").run(offset);
      });
    }
    const [timelineLog, dashboardLog] = sidecars;
    if (timelineLog === undefined || dashboardLog === undefined) throw new Error("log-database-open-failed");
    assertPredecessorLogParity(state, { timeline: timelineLog.db, dashboard: dashboardLog.db });
  } finally {
    for (const sidecar of sidecars) sidecar.db.close();
  }
}

export function openLogDatabases(statePath: string, root: string, liveWriter = false) {
  if (liveWriter && isMainThread) throw new Error("debug-log-writer-thread-required");
  const directory = fileStatus(root);
  if (!directory.isDirectory() || privatePathRejects(root, directory, "owner")) throw new Error("log-database-root-unsafe");
  validateFile(statePath, true);
  const state = openReadOnlyDatabase(statePath, 5000);
  const opened: Sidecar[] = [];
  const close = () => {
    const errors: unknown[] = [];
    for (const db of [state, ...opened.map(entry => entry.db)]) {
      try { db.close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "log-database-close-failed");
  };
  try {
    const binding = bindingSchema.parse(state.prepare("SELECT installation_id,profile_id FROM database_states WHERE id=1").get());
    const version = pragmaInteger(state, "user_version");
    if (liveWriter && (pragmaInteger(state, "application_id") !== AUTHORITY_APPLICATION_ID || version !== CURRENT_AUTHORITY_SCHEMA_VERSION)) {
      throw new Error("debug-log-writer-state-schema-mismatch");
    }
    const predecessor = version < LOG_DATABASE_CUTOVER_AUTHORITY_SCHEMA_VERSION;
    const archivePath = historyArchivePath(root);
    const archive = fileStatus(archivePath, true);
    const archiveIdentity = archive === undefined ? "" : `${archive.dev}:${archive.ino}:${fileModified(archive)}:${archive.size}`;
    if (archive !== undefined) attachHistoryArchive(state, archivePath, { installationId: binding.installation_id, profileId: binding.profile_id }, "validate");
    // Archived history occupies the log's lowest cursors.
    const offset = archive === undefined ? 0
      : LogPositionSchema.parse(state.prepare("SELECT coalesce(max(cursor),0) AS cursor FROM history.timeline_events").get()).cursor;
    opened.push(openSidecar(root, timeline, binding));
    opened.push(openSidecar(root, dashboard, binding));
    const [timelineLog, dashboardLog] = opened;
    if (timelineLog === undefined || dashboardLog === undefined) throw new Error("log-database-open-failed");
    const runOwner = state.prepare("SELECT * FROM main.runs WHERE id=?");
    const liveRuns = state.prepare("SELECT id FROM main.runs WHERE state<>'terminal'");

    /** A predecessor store still holds its log rows: the files mirror them, archived history first. */
    const reconcilePredecessor = (restoring: boolean) => inTransaction(state, "BEGIN", () => {
      for (const entry of opened) {
        const isTimeline = entry.table === "timeline_events";
        const source = isTimeline && archive !== undefined ? "temp.timeline_events" : `main.${entry.table}`;
        const predicate = isTimeline ? "kind<>'operation-confirmed'" : "1";
        const sourceRow = state.prepare(`SELECT * FROM ${source} WHERE cursor=? AND ${predicate}`);
        const history = isTimeline ? archiveIdentity : "";
        inTransaction(entry.db, "BEGIN IMMEDIATE", () => {
          const previous = LogStateSchema.parse(entry.position.get());
          if (previous.history !== history || restoring) {
            entry.clear.run();
            entry.reset.run(history);
          }
          const stale: number[] = [];
          for (const raw of entry.keys.iterate()) {
            const { cursor, id, payload_json: payload } = rowKeySchema.parse(raw);
            const row = sourceRow.get(cursor);
            if (row === undefined) stale.push(cursor);
            else if (row.id !== id || row.payload_json !== payload) throw new Error("log-database-source-mismatch");
          }
          for (const cursor of stale) entry.remove.run(cursor);
          for (const row of state.prepare(`SELECT * FROM ${source} WHERE ${predicate} ORDER BY cursor`).iterate()) {
            entry.append(entry.read(row), row.payload_json);
          }
          const sequence = LogPositionSchema.parse(state.prepare("SELECT coalesce((SELECT seq FROM main.sqlite_sequence WHERE name=?),0) AS cursor")
            .get(entry.table)).cursor;
          entry.advance.run(sequence + (isTimeline ? offset : 0));
          if (isTimeline) entry.db.prepare("UPDATE log_position SET history_through=? WHERE id=1").run(offset);
        });
      }
    });

    /** Archived history occupies the lowest timeline cursors; a changed archive replaces them and moves native rows above it. */
    const reconcileHistory = (restoring: boolean) => inTransaction(state, "BEGIN", () => inTransaction(timelineLog.db, "BEGIN IMMEDIATE", () => {
      const previous = LogStateSchema.parse(timelineLog.position.get());
      if (previous.history === archiveIdentity && !restoring) return;
      const { history_through: through } = HistoryThroughSchema.parse(timelineLog.db.prepare("SELECT history_through FROM log_position WHERE id=1").get());
      const native = restoring ? [] : timelineLog.db.prepare("SELECT * FROM timeline_events WHERE cursor>? ORDER BY cursor").all(through).map(timelineEventFromRow);
      timelineLog.clear.run();
      let archived = 0;
      if (archive !== undefined) {
        for (const raw of state.prepare("SELECT * FROM history.timeline_events WHERE kind NOT IN ('operation-confirmed','debug') ORDER BY cursor").iterate()) {
          const record = timelineEventFromRow(raw);
          timelineLog.append(record, canonicalJsonStringify(record));
          archived = record.cursor;
        }
      }
      const first = native[0]?.cursor;
      const shift = first !== undefined && first <= archived ? archived - first + 1 : 0;
      let last = archived;
      for (const record of native) {
        const moved = TimelineEventRecordSchema.parse({ ...record, cursor: record.cursor + shift });
        timelineLog.append(moved, canonicalJsonStringify(moved));
        last = moved.cursor;
      }
      timelineLog.db.prepare("UPDATE log_position SET history=?,history_through=?,cursor=max(cursor+?,?) WHERE id=1")
        .run(archiveIdentity, archived, shift, last);
    }));

    /** A run deleted before the writer handled its purge leaves a tombstone in state: its log rows go at the next reconcile. */
    const purgeDeletedRuns = () => inTransaction(state, "BEGIN", () => {
      const tombstone = state.prepare("SELECT 1 FROM main.deleted_runs WHERE run_id=?");
      for (const sidecar of opened) {
        const runIds = sidecar.db.prepare(`SELECT DISTINCT run_id FROM ${sidecar.table} WHERE run_id IS NOT NULL`).all()
          .map(row => z.object({ run_id: z.string() }).parse(row).run_id).filter(runId => tombstone.get(runId) !== undefined);
        if (runIds.length > 0) inTransaction(sidecar.db, "BEGIN IMMEDIATE", () => { for (const runId of runIds) sidecar.removeRun.run(runId); });
      }
    });

    const refreshLiveRuns = (db: DatabaseSync) => {
      db.exec("CREATE TEMP TABLE IF NOT EXISTS live_runs(id TEXT PRIMARY KEY) STRICT; DELETE FROM temp.live_runs");
      const insert = db.prepare("INSERT INTO temp.live_runs(id) VALUES(?)");
      for (const raw of liveRuns.iterate()) insert.run(LiveRunSchema.parse(raw).id);
    };
    const pruneTimeline = (before: string) => {
      refreshLiveRuns(timelineLog.db);
      const { history_through: through } = HistoryThroughSchema.parse(timelineLog.db.prepare("SELECT history_through FROM log_position WHERE id=1").get());
      // Pair adjacent span boundaries at their native identity before deleting either side.
      timelineLog.db.prepare(`WITH span_peers AS MATERIALIZED (
          SELECT cursor, CASE WHEN kind = 'span.ended'
            THEN lag(kind = 'span.ended' OR expires, 1, 1) OVER span
            ELSE lead(kind = 'span.ended' AND expires, 1, 0) OVER span
            END AS peer_expires
          FROM (
            SELECT cursor, kind, run_id, worker_id, workflow, payload_json,
              retention_class = 'ordinary' AND retention_date < ?1 AS expires
            FROM timeline_events WHERE kind IN ('span.started', 'span.ended', 'run.claimed')
          )
          WINDOW span AS (PARTITION BY run_id, worker_id, workflow,
            CASE WHEN kind = 'run.claimed' THEN 'run' ELSE json_extract(payload_json,'$.payload.event.kind') END,
            json_extract(payload_json,'$.payload.event.pid'),
            json_extract(payload_json,'$.payload.event.attempt'),
            json_extract(payload_json,'$.payload.event.traceId'),
            json_extract(payload_json,'$.payload.event.spanPath'),
            json_extract(payload_json,'$.payload.event.workerId'),
            json_extract(payload_json,'$.payload.event.claimGeneration')
            ORDER BY cursor)
        )
        DELETE FROM timeline_events WHERE retention_class = 'ordinary' AND retention_date < ?1 AND cursor > ?2
          AND kind <> 'gate.resolved'
          AND (run_id IS NULL OR run_id NOT IN (SELECT id FROM temp.live_runs))
          AND cursor NOT IN (SELECT cursor FROM span_peers WHERE NOT peer_expires)`).run(before, through);
    };
    const pruneDebug = (before: string) => {
      refreshLiveRuns(dashboardLog.db);
      // An SSE start and its settle expire together, when the later of the two does.
      dashboardLog.db.prepare(`WITH sse_expiry AS MATERIALIZED (
          SELECT cursor, min(pinned = 0) OVER stream AND max(retention_date) OVER stream < ?1 AS expires
          FROM debug_events WHERE json_extract(payload_json,'$.payload.event.category') = 'sse'
            AND json_extract(payload_json,'$.payload.event.phase') IN ('started', 'settled')
          WINDOW stream AS (PARTITION BY json_extract(payload_json,'$.scope'),
            json_extract(payload_json,'$.payload.event.correlationId'))
        )
        DELETE FROM debug_events WHERE pinned = 0 AND retention_date < ?1
          AND COALESCE((SELECT expires FROM sse_expiry WHERE cursor = debug_events.cursor), 1)
          AND (run_id IS NULL OR run_id NOT IN (SELECT id FROM temp.live_runs))`).run(before);
    };
    const appendDebug = (record: DebugTimelineAppend): Readonly<{ state: "inserted" | "existing" }> | "budget-full" => {
      if (record.scope.kind === "run") {
        const row = runOwner.get(record.scope.runId);
        requireTimelineRunOwner(record.workflow, row === undefined ? undefined : runRecordFromRow(row), Error);
      }
      const existing = dashboardLog.byId.get(record.eventId);
      if (existing !== undefined) {
        const stored = debugEventFromRow(existing);
        if (record.payload.event.category === "client") assertSameClientDebugReport(record, stored);
        else if (timelineAppendContent(stored) !== canonicalJsonStringify(record)) throw new Error("timeline-event-identity-conflict");
        return { state: "existing" };
      }
      if (!record.payload.event.pinned) {
        const { cursor } = LogStateSchema.parse(dashboardLog.position.get());
        const bytes = Buffer.byteLength(canonicalJsonStringify({ ...record, cursor: cursor + 1 }), "utf8");
        if (unpinnedDebugBytes(dashboardLog.db) + bytes > DEBUG_BYTE_BUDGET) return "budget-full";
      }
      return appendNext(dashboardLog, record);
    };
    return {
      stateVersion: () => readIntPragma(state, "data_version"),
      pragmas: () => opened.map(({ db }) => ({ journalMode: journalMode(db), synchronous: pragmaInteger(db, "synchronous"),
        secureDelete: pragmaInteger(db, "secure_delete"), userVersion: pragmaInteger(db, "user_version") })),
      reconcile: (restoring = false) => {
        if (predecessor) return reconcilePredecessor(restoring);
        reconcileHistory(restoring);
        purgeDeletedRuns();
      },
      assertRunOwners: () => {
        for (const sidecar of opened) {
          for (const row of sidecar.db.prepare(`SELECT DISTINCT run_id FROM ${sidecar.table} WHERE run_id IS NOT NULL`).iterate()) {
            if (runOwner.get(z.object({ run_id: z.string() }).parse(row).run_id) === undefined) throw new Error("backup-log-boundary-unproved");
          }
        }
      },
      apply: (mutations: readonly LogMutation[]) => {
        if (predecessor) throw new Error("log-database-predecessor-state");
        const notes: TimelineEventRecord[] = [];
        const timelineMutations = mutations.filter(mutation => mutation.kind !== "append" || mutation.record.payload.kind !== "debug");
        const debugMutations = mutations.filter(mutation => mutation.kind !== "append" || mutation.record.payload.kind === "debug");
        inTransaction(state, "BEGIN", () => {
          if (timelineMutations.length > 0) inTransaction(timelineLog.db, "BEGIN IMMEDIATE", () => {
            for (const mutation of timelineMutations) {
              if (mutation.kind === "append") {
                const { scope } = mutation.record;
                if (scope.kind === "run") {
                  // A row published after its run was deleted is dropped: the deletion already removed the run's logs.
                  const row = runOwner.get(scope.runId);
                  if (row === undefined) continue;
                  requireTimelineRunOwner(mutation.record.workflow, runRecordFromRow(row), Error);
                }
                const appended = appendNext(timelineLog, mutation.record);
                if (appended.state === "inserted" && notes.length <= LOG_BATCH_SIZE && isLiveRunNote(appended.record)) notes.push(appended.record);
              } else if (mutation.kind === "prune") {
                if (mutation.timelineBefore !== undefined) pruneTimeline(mutation.timelineBefore);
              } else for (const runId of mutation.runIds) timelineLog.removeRun.run(runId);
            }
          });
          if (debugMutations.length > 0) inTransaction(dashboardLog.db, "BEGIN IMMEDIATE", () => {
            for (const mutation of debugMutations) {
              if (mutation.kind === "append") {
                const record = DebugTimelineAppendSchema.parse(mutation.record);
                try { appendDebug(record); }
                catch (error) {
                  // A worker's debug row is a diagnostic: a refused owner or identity drops that row, never the batch.
                  if (!DebugAppendRefusalSchema.safeParse(error instanceof Error ? error.message : undefined).success) throw error;
                }
              } else if (mutation.kind === "prune") {
                if (mutation.debugBefore !== undefined) pruneDebug(mutation.debugBefore);
              } else for (const runId of mutation.runIds) dashboardLog.removeRun.run(runId);
            }
          });
        });
        return notes.length <= LOG_BATCH_SIZE ? notes : [];
      },
      commitDebug(records: readonly DebugTimelineAppend[]): readonly { result: DebugAppendResult; row?: TimelineEventRecord }[] {
        if (!liveWriter) throw new Error("debug-log-writer-thread-required");
        return inTransaction(state, "BEGIN", () => inTransaction(dashboardLog.db, "BEGIN IMMEDIATE", () => records.map(record => {
          try {
            const outcome = appendDebug(record);
            return outcome === "budget-full" ? { result: "budget-full" as const } : { result: outcome.state };
          } catch (error) {
            const refusal = DebugAppendRefusalSchema.safeParse(error instanceof Error ? error.message : undefined);
            if (refusal.success) return { result: refusal.data };
            throw error;
          }
        })));
      },
      close,
    };
  } catch (error) {
    try { close(); }
    catch (failure) { throw new AggregateError([error, failure], "log-database-open-failed", { cause: failure }); }
    throw error;
  }
}

/** Profile onboarding logs before any log writer runs, so its rows go straight to the log files once state is closed. */
export function applyProfileOnboardingLogs(statePath: string, root: string, mutations: readonly LogMutation[]): void {
  if (mutations.length === 0) return;
  const logs = openLogDatabases(statePath, root);
  try { logs.apply(mutations); }
  finally { logs.close(); }
}

/**
 * Step one of a backup's log files: consistent copies of the live ones, taken before the state snapshot, since `state.db` no
 * longer holds notes, spans or debug rows. Sealing them against that snapshot leaves archived history to the restore.
 */
export async function copyLiveLogDatabases(liveRoot: string, destination: string): Promise<void> {
  for (const spec of [timeline, dashboard]) {
    const live = join(liveRoot, spec.file);
    if (!validateFile(live, false)) continue;
    const target = join(destination, spec.file);
    closeSync(openSync(target, "wx", 0o600));
    await backupReadOnlyDatabase(live, target, 5000);
  }
}

/**
 * Step two, against the state snapshot taken after the copies: the writer appends only for runs state holds and run deletions
 * leave tombstones, so every copied run row has its run or a tombstone in the snapshot; any other row refuses the pair.
 */
export function sealBackupLogDatabases(statePath: string, destination: string): void {
  const snapshot = createReadonlyAuthoritySnapshot(statePath);
  try {
    const logs = openLogDatabases(snapshot.path, destination);
    try {
      logs.reconcile();
      logs.assertRunOwners();
    } finally { logs.close(); }
  } finally { snapshot.dispose(); }
}

export function restoreLogDatabases(statePath: string, root: string): void {
  const snapshot = createReadonlyAuthoritySnapshot(statePath);
  try {
    const logs = openLogDatabases(snapshot.path, root);
    try { logs.reconcile(true); }
    finally { logs.close(); }
  } finally { snapshot.dispose(); }
}
