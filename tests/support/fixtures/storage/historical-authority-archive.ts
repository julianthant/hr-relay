import { SavedWorkbookSchema, encodeSavedWorkbook } from "../../../../src/models/dashboard/workbooks.js";
import { DatabaseSync } from "node:sqlite";
import { inspectOpenDatabase } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { initializeLogDatabases } from "../../../../src/backend/storage/sqlite/log-database-maintenance.js";
import { withReadonlyAuthoritySnapshot } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { SQLITE_MIGRATIONS, AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { StoppedAuthorityBackupManifestSchema } from "../../../../src/backend/storage/sqlite/recovery-contracts.js";
import { authoritySourceDatabaseIdentity } from "../../../../src/backend/storage/sqlite/database-identity.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../../../../src/backend/storage/source-closure.js";
import type { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";

type ArchiveOptions = {
  version: 6 | 7 | 8 | typeof CURRENT_AUTHORITY_SCHEMA_VERSION;
  lifetime: RuntimeLifetimeLock;
  binding: { installationId: string; profileId: string };
  copyValue: string | undefined;
};

export function historicalAuthorityArchive(profileRoot: string, options: ArchiveOptions) {
  const { version, lifetime, binding } = options;
  const primaryPath = join(profileRoot, "state.db"), primaryDigest = createHash("sha256").update(readFileSync(primaryPath)).digest("hex");
  let primary: ReturnType<typeof inspectOpenDatabase>;
  try { primary = withReadonlyAuthoritySnapshot(primaryPath, database => inspectOpenDatabase(database, CURRENT_AUTHORITY_SCHEMA_VERSION)); }
  catch (error) { lifetime.retainSourceClosure(error); throw error; }
  const directory = join(profileRoot, "backups", "authority"), createdAt = new Date().toISOString();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const backupFileName = `authority-g${primary.authorityGeneration}-${Date.parse(createdAt)}-${randomUUID()}.sqlite`, path = join(directory, backupFileName);
  let inspection: ReturnType<typeof inspectOpenDatabase> | undefined;
  if (version === CURRENT_AUTHORITY_SCHEMA_VERSION) {
    writeFileSync(path, readFileSync(primaryPath), { mode: 0o600, flag: "wx" });
    inspection = primary;
  } else {
    inspection = createPredecessor(path, options, primary.authorityGeneration, createdAt);
  }
  assert.ok(inspection);
  const observed = inspection, bytes = readFileSync(path), sha256 = createHash("sha256").update(bytes).digest("hex");
  const source = version === 6 ? { kind: "unbound-predecessor" as const, schemaVersion: 6 as const,
    authorityContentFingerprint: observed.authorityContentFingerprint } : { kind: "profile" as const, binding };
  const logFiles = version === CURRENT_AUTHORITY_SCHEMA_VERSION ? publishLogs(directory, path, bytes) : undefined;
  const manifest = StoppedAuthorityBackupManifestSchema.parse({ kind: "hrauto-authority-backup", manifestVersion: version === 6 ? 3 : 4,
    backupFileName, sourceDatabaseIdentity: authoritySourceDatabaseIdentity(source), applicationId: observed.applicationId,
    schemaVersion: version, ...(version === 6 ? {} : binding), pageCount: observed.pageCount, authorityGeneration: observed.authorityGeneration,
    authorityContentFingerprint: observed.authorityContentFingerprint, createdAt, byteSize: bytes.length, sha256,
    ...(logFiles === undefined ? {} : { logFiles }),
    verification: { state: "verified", observedFrom: "backup-copy", observedAt: createdAt, applicationId: observed.applicationId,
      schemaVersion: version, ...(version === 6 ? {} : binding), pageCount: observed.pageCount, authorityGeneration: observed.authorityGeneration,
      authorityContentFingerprint: observed.authorityContentFingerprint, quickCheck: observed.quickCheck,
      foreignKeyViolations: observed.foreignKeyViolations, invariantViolations: observed.invariantViolations, exactTableRegistry: observed.exactTableRegistry } });
  const manifestPath = `${path}.manifest.json`;
  writeFileSync(manifestPath, `${canonicalJsonStringify(manifest)}\n`, { mode: 0o600, flag: "wx", flush: true });
  assert.equal(createHash("sha256").update(readFileSync(primaryPath)).digest("hex"), primaryDigest);
  return Object.freeze({ path, manifestPath, manifest });
}

function publishLogs(directory: string, path: string, bytes: Buffer) {
  const stage = mkdtempSync(join(directory, ".fixture-logs-"));
  try {
    const stagedAuthority = join(stage, "state.db");
    writeFileSync(stagedAuthority, bytes, { mode: 0o600, flag: "wx" });
    initializeLogDatabases(stagedAuthority, stage);
    const publish = (name: string) => {
      const sourcePath = join(stage, `${name}.db`), bytes = readFileSync(sourcePath);
      renameSync(sourcePath, `${path}.${name}.db`);
      return { byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    };
    return { timeline: publish("timeline"), dashboard: publish("dashboard") };
  } finally { rmSync(stage, { recursive: true }); }
}

function createPredecessor(path: string, options: ArchiveOptions, generation: number, createdAt: string) {
  const { version, binding, copyValue, lifetime } = options;
  let inspection: ReturnType<typeof inspectOpenDatabase> | undefined;
  writeFileSync(path, Buffer.alloc(0), { mode: 0o600, flag: "wx" });
  const database = new DatabaseSync(path);
  let failure: { error: unknown } | undefined;
  try {
    for (const migration of SQLITE_MIGRATIONS.filter(row => row.version <= version)) for (const statement of migration.statements) database.exec(statement);
    if (version >= 7) database.prepare("INSERT INTO database_states(id,schema_version,authority_generation,updated_at,search_generation,search_state,installation_id,profile_id) VALUES(1,?,?,?,NULL,'unbuilt',?,?)")
      .run(version, generation, createdAt, binding.installationId, binding.profileId);
    else database.prepare("INSERT INTO database_states(id,schema_version,authority_generation,updated_at,search_generation,search_state) VALUES(1,?,?,?,NULL,'unbuilt')")
      .run(version, generation, createdAt);
    database.exec(`PRAGMA user_version=${version}; PRAGMA application_id=${AUTHORITY_APPLICATION_ID}`);
    if (copyValue !== undefined) copyWorkbook(database, lifetime, createdAt, copyValue);
    inspection = inspectOpenDatabase(database, version);
  } catch (error) { failure = { error }; }
  if (failure !== undefined && hasUnprovedSourceClosure(failure.error)) {
    lifetime.retainSourceClosure(failure.error); retainUnprovedSourceOwners(failure.error, { database, admission: { lifetime } }); throw failure.error;
  }
  try { database.close(); }
  catch (error) {
    const retained = retainAuthoritySourceClosure(failure === undefined ? [error] : [failure.error, error], { database, admission: { lifetime } });
    lifetime.retainSourceClosure(retained); throw retained;
  }
  if (failure !== undefined) throw failure.error;
  return inspection;
}

function copyWorkbook(database: DatabaseSync, lifetime: RuntimeLifetimeLock, createdAt: string, copyValue: string) {
  const libraryId = randomUUID();
  const saved = SavedWorkbookSchema.parse({ libraryId, version: 1, createdAt, savedAt: createdAt,
    workbook: { libraryId, name: "Synthetic historical copy.xlsx", themes: [], hasFormulas: false,
      sheets: [{ id: "sheet", name: "Synthetic", width: 1, hidden: [], rows: [{ id: "row", cells: [{ value: copyValue }] }] }] } });
  const values = [saved.libraryId, saved.version, saved.createdAt, saved.savedAt, JSON.stringify(encodeSavedWorkbook(saved))];
  database.exec('BEGIN');
  try {
    database.prepare('INSERT INTO workbook_library(id,version,created_at,saved_at,payload_json) VALUES(?,?,?,?,?)').run(...values);
    database.prepare('INSERT INTO workbook_library_history(workbook_id,version,created_at,saved_at,payload_json) VALUES(?,?,?,?,?)').run(...values);
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); }
    catch (cleanup) {
      const retained = retainAuthoritySourceClosure([error, cleanup], { database, admission: { lifetime } });
      lifetime.retainSourceClosure(retained); throw retained;
    }
    throw error;
  }
}
