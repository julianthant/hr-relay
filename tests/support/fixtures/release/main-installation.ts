import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { onTestFinished } from "vitest";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { PROFILE_LOG_FILES } from "../../../../src/backend/storage/events/log-mutations.js";
import { inspectNativeBackupCopy } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { authoritySourceDatabaseIdentity } from "../../../../src/backend/storage/sqlite/database-identity.js";
import { withReadonlyAuthoritySnapshot } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { AUTHORITY_APPLICATION_ID, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { runRecordColumns, runRecordFromRow } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { workbookFormats } from "../../helpers/storage/ready-bound-upgrade.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../../src/rules/validation/canonical-json.js";
import { BOUND_FIXTURE_SIGN_IN, prepareUnenrolledPredecessor } from "../../helpers/admission-fixture.js";
import { createProfileSessionWorld } from "../../helpers/backend/profile-session-world.js";
import { restorePreRunsNotificationsSettingsRows } from "../storage/person-preferences-predecessor.js";
import { retainedHistoricalData } from "../storage/retained-historical-data.js";
import { stoppedLoginFiles } from "../storage/stopped-login.js";

const createdAt = "2026-09-06T12:00:00.000Z";

function mainAuthority(profileRoot: string, installationId: string, profileId: string) {
  const databasePath = join(profileRoot, "state.db");
  for (const name of ["state.db", "state.db-wal", "state.db-shm", ...PROFILE_LOG_FILES]) rmSync(join(profileRoot, name), { force: true });
  writeFileSync(databasePath, "", { flag: "wx", mode: 0o600 });
  {
    using database = new DatabaseSync(databasePath);
    for (const migration of SQLITE_MIGRATIONS.filter(row => row.version <= 30)) {
      for (const statement of migration.statements) database.exec(statement);
    }
    database.prepare(`INSERT INTO database_states(id,schema_version,authority_generation,updated_at,search_generation,search_state,installation_id,profile_id)
      VALUES(1,30,1,?,NULL,'unbuilt',?,?)`).run(createdAt, installationId, profileId);
    database.exec(`PRAGMA user_version=30; PRAGMA application_id=${AUTHORITY_APPLICATION_ID}; PRAGMA journal_mode=WAL`);
  }
  retainedHistoricalData({ databasePath, profileRoot }, false, 30);
  using prior = new DatabaseSync(databasePath);
  restorePreRunsNotificationsSettingsRows(prior);
  return databasePath;
}

function quitRecords(machine: string, profileRoot: string, owner: { installationId: string; profileId: string; sessionGeneration: number },
  fault?: "open browser" | "unfinished logout") {
  const { installationId, profileId, sessionGeneration } = owner;
  const browserRoot = `profiles/${profileId}/browsers`;
  mkdirSync(join(profileRoot, "browsers", "commands", "sharepoint"), { mode: 0o700, recursive: true });
  const root = { handle: 1, profileId, profileRoot: browserRoot, directory: browserRoot + "/commands/sharepoint",
    owner: { kind: "command", commandId: randomUUID(), requestDigest: "a".repeat(64), system: "sharepoint" },
    sessionGeneration, credentialFingerprint: null,
    launch: { launchId: randomUUID(), generation: 1, state: fault === "open browser" ? "open" : "closed" } };
  writeFileSync(join(machine, "browser-roots.json"), JSON.stringify({ schemaVersion: 3, installationId, revision: 4,
    nextHandle: 2, nextGeneration: 2, roots: [root] }), { mode: 0o600 });
  const directory = join(machine, "operations");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fault !== "unfinished logout") return [];
  const { dev, ino } = statSync(join(profileRoot, "state.db"), { bigint: true });
  const operationId = randomUUID();
  const operation = { schemaVersion: 3, kind: "logout", operationId, profileId, sessionGeneration, at: createdAt,
    phase: "admitted", source: { database: { device: String(dev), inode: String(ino) } } };
  const text = canonicalJsonStringify(operation);
  writeFileSync(join(directory, operationId + ".json"), text, { mode: 0o600 });
  return [{ operationId, digest: createHash("sha256").update(text).digest("hex") }];
}

function foreignAuthority() {
  const root = mkdtempSync(join(tmpdir(), "release-foreign-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return mainAuthority(root, randomUUID(), randomUUID());
}

export function shutdownBackup(profileRoot: string, foreign = false) {
  const directory = join(profileRoot, "backups", "authority");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const database = foreign ? foreignAuthority() : join(profileRoot, "state.db");
  const { installationId, profileId, authorityGeneration, authorityContentFingerprint, pageCount } =
    withReadonlyAuthoritySnapshot(database, db => inspectNativeBackupCopy(db, 30));
  assert.ok(installationId && profileId);
  const backupFileName = `authority-g${authorityGeneration}-20261002120000000-${randomUUID()}.shutdown.sqlite`;
  const path = join(directory, backupFileName);
  copyFileSync(database, path);
  const fields = { applicationId: AUTHORITY_APPLICATION_ID, schemaVersion: 30, installationId, profileId,
    authorityGeneration, authorityContentFingerprint, pageCount };
  const bytes = readFileSync(path), at = "2026-10-02T12:00:00.000Z";
  const manifest = { kind: "hrauto-authority-backup", manifestVersion: 4, backupFileName, createdAt: at, ...fields,
    sourceDatabaseIdentity: authoritySourceDatabaseIdentity({ kind: "profile", binding: { installationId, profileId } }),
    byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
    verification: { ...fields, state: "verified", observedFrom: "backup-copy", observedAt: at, quickCheck: "ok",
      foreignKeyViolations: 0, invariantViolations: [], exactTableRegistry: true } };
  writeFileSync(path + ".manifest.json", JSON.stringify(manifest), { mode: 0o600 });
  return path;
}

export async function mainInstallation(fault?: "open browser" | "unfinished logout") {
  const world = await createProfileSessionWorld(), session = world.open();
  const { lifetime } = world.machine, workspace = world.machine.readInstallationContext()?.workspace;
  assert.ok(lifetime instanceof RuntimeLifetimeLock && workspace);
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  const { profileId } = await world.signUp(session, { firstName: "Test", lastName: "Person", ...BOUND_FIXTURE_SIGN_IN, createdAt });
  await session.close();
  const { installationId, revision, sessionGeneration, profiles, activeProfileId } = world.machine.readProfileRegistry();
  const [row] = profiles;
  assert.ok(row?.registration.onboardingCompletion);
  prepareUnenrolledPredecessor(world.machine, profileId);
  world.machine.release();
  const machine = join(world.machineRoot, "machine"), control = join(workspace, ".tracker", "control");
  const profileRoot = join(world.machineRoot, "profiles", profileId);
  const database = mainAuthority(profileRoot, installationId, profileId);
  const operations = quitRecords(machine, profileRoot, { installationId, profileId, sessionGeneration }, fault);
  const touch = { receiptDigest: "c".repeat(64), softwareInterceptionDisabled: true, operatorConfirmedAt: createdAt };
  const document = { schemaVersion: 4, installationId, revision, sessionGeneration, activeProfileId,
    profiles: [{ ...row, lastSignedInAt: createdAt, registration: { ...row.registration,
      onboardingCompletion: { ...row.registration.onboardingCompletion, touch } } }] };
  stoppedLoginFiles(machine, [profileId]);
  writeFileSync(join(machine, "profiles.json"), JSON.stringify(document));
  writeFileSync(join(machine, "profile-registry-version.json"), JSON.stringify({ schemaVersion: 9 }));
  writeFileSync(join(control, "profile-registry.json"), JSON.stringify({ schemaVersion: 7, installationId, revision,
    generation: sessionGeneration, operations, digest: createHash("sha256").update(canonicalJsonStringify(document)).digest("hex") }));
  const snapshot = () => readdirSync(workspace, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : entry.name];
  }).sort();
  return { workspace, lifetime, control, machine, profileRoot, profileId, database, snapshot };
}

export function queueMissingWorkbookVersion(path: string) {
  using database = new DatabaseSync(path);
  const run = runRecordFromRow(database.prepare("SELECT *, NULL AS pause_state FROM runs").get());
  const reference = workbookFormats.find(row => row.format === "named-keyed");
  assert.ok(reference);
  const bound = { schemaHash: deriveSchemaHash(reference.schema, "output"), value: JsonValueSchema.parse(reference.schema.parse(reference.value)) };
  const queued = runRecordColumns({ ...run, lifecycle: { state: "queued" }, input: { ...run.input, workbookReferences: [bound] } });
  database.prepare("UPDATE runs SET state='queued', outcome=NULL, lifecycle_json=? WHERE id=?").run(queued.lifecycle_json, run.envelope.runId);
}
