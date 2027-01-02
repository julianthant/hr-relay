import assert from "node:assert/strict";
import { chmodSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { z } from "zod";
import { applyAuthorityMigrationsAfter } from "../../../../src/backend/storage/sqlite/authority-upgrades.js";
import { changeLogHighWater, readAuthorityChanges, validateAuthorityChanges } from "../../../../src/backend/storage/sqlite/authority-change-admission.js";
import { checkStagedHistory, writeHistoryArchive } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { NOW, UUID_2, UUID_3 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { runRecordFromRow } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { createWorkbookLibraryRepository, validateWorkbookLibrary } from "../../../../src/backend/storage/sqlite/workbook-library-repository.js";
import { admitsRunReferenceAuthority } from "../../../../src/backend/storage/sqlite/workbook-library-upgrade.js";
import { liveRunWorkbookReference, readRetainedWorkbookReference } from "../../../../src/backend/workbooks/carried-run-references.js";
import { parseRunWorkbookReference, WorkbookOperationSchema } from "../../../../src/models/dashboard/workbooks.js";
import { RunRecordBeforePauseOriginSchema } from "../../../../src/models/run/record.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { initializeWorkbookPredecessor, insertRun, namedReference, seedSpreadsheet, upgrade, workbook, workbookCarryLifecycles } from "../../../support/fixtures/storage/workbook-no-versions.js";

function carry(database: DatabaseSync, reference: ReturnType<typeof namedReference>, fields: object = {}) {
  const run = RunRecordBeforePauseOriginSchema.parse({ ...QUEUED_RUN, ...fields, input: { ...QUEUED_RUN.input, workbookReferences: [reference] } });
  const columns = insertRun(database, run);
  return { run, columns };
}

const repositoryOf = (database: DatabaseSync) =>
  createWorkbookLibraryRepository({ database, read: work => work(), mutate: () => { throw new Error("read-only proof"); } });
const lifecycleOf = (database: DatabaseSync, runId: string) => database.prepare("SELECT lifecycle_json FROM runs WHERE id=?").get(runId)?.lifecycle_json;
const expectedLifecycleBytes = (json: string) => {
  const lifecycle = z.record(z.string(), z.unknown()).parse(JSON.parse(json));
  if (lifecycle.pause === undefined) return json;
  const pause = z.looseObject({}).parse(lifecycle.pause);
  return JSON.stringify(Object.fromEntries(Object.entries(lifecycle).map(([key, value]) => [key, key === "pause" ? { ...pause, origin: "operator" } : value])));
};
const RetainedRow = z.strictObject({ libraryId: z.string(), versionId: z.string(), workbookDigest: z.string(), contentRevision: z.number().nullable() });
const retainedRows = (database: DatabaseSync) => database.prepare("SELECT payload_json FROM workbook_run_versions ORDER BY id").all()
  .map(row => RetainedRow.parse(JSON.parse(String(row.payload_json))));

it.each(workbookCarryLifecycles)("carries a $label run that started on an unselected version and reads that version's content", ({ fields }) => {
  using database = new DatabaseSync(":memory:");
  initializeWorkbookPredecessor(database);
  seedSpreadsheet(database, "Roster", 2);
  const reference = namedReference("Roster", 1);
  const { run, columns } = carry(database, reference, fields);

  upgrade(database);

  assert.equal(lifecycleOf(database, run.envelope.runId), expectedLifecycleBytes(String(columns.lifecycle_json)));
  const repository = repositoryOf(database);
  const read = readRetainedWorkbookReference(repository, reference, { typeId: "roster", keys: ["Roster-reviewed"] });
  assert.deepEqual(read.reference.snapshot.rows, [{ key: "Roster-reviewed", state: "matched",
    matches: [{ sheetId: "sheet", rowId: "row", values: [{ fieldId: "roster.code", value: "Roster-reviewed" }, { fieldId: "roster.status", value: null }] }] }]);
  assert.equal(repository.read("Roster")?.workbook.sheets[0].rows[1].cells[0].value, "Roster-exported");
  assert.deepEqual(retainedRows(database).map(({ versionId, contentRevision }) => ({ versionId, contentRevision })), [{ versionId: "pick-1", contentRevision: null }]);
  assert.throws(() => liveRunWorkbookReference(repository, reference), { code: "WORKBOOK_VERSION_CONFLICT" });
});

it.each(["selectedRow", "namedAll"] as const)("carries a schema-56 %s reference and its exact workbook content", kind => {
  using database = new DatabaseSync(":memory:");
  for (const migration of SQLITE_MIGRATIONS.filter(({ version }) => version <= 56)) {
    for (const statement of migration.statements) database.exec(statement);
  }
  seedSpreadsheet(database, "Roster", 2);
  const reference = namedReference("Roster", 1, kind);
  const { run, columns } = carry(database, reference);
  const original = database.prepare(`SELECT p.digest,p.payload_json FROM workbook_payloads p
    JOIN workbook_library_snapshots s ON p.digest=json_extract(s.payload_json,'$.workbookDigest') WHERE s.id=?`)
    .get(JSON.stringify(["Roster", "pick-1"]));
  assert.equal(typeof original?.digest, "string");

  database.exec("BEGIN EXCLUSIVE");
  applyAuthorityMigrationsAfter(database, 56, { now: "2026-12-04T01:00:00.000Z", captureFile: () => { throw new Error("capture unexpected"); } });
  database.exec("COMMIT");

  assert.deepEqual(database.prepare("SELECT digest,payload_json FROM workbook_payloads WHERE digest=?").get(original?.digest ?? null), original);
  assert.equal(lifecycleOf(database, run.envelope.runId), columns.lifecycle_json);
  const repository = repositoryOf(database);
  assert.equal(repository.runVersion("Roster", "pick-1")?.workbook.sheets[0].rows[1].cells[0].value, "Roster-reviewed");
  const stored = runRecordFromRow(database.prepare("SELECT * FROM runs WHERE id=?").get(run.envelope.runId));
  const [bound] = stored.input.workbookReferences ?? [];
  assert.ok(bound);
  const { snapshot } = parseRunWorkbookReference(bound);
  assert.deepEqual(snapshot.rows, [{ key: "Roster-reviewed", state: "matched",
    matches: [{ sheetId: "sheet", rowId: "row", values: { "roster.code": "Roster-reviewed", "roster.status": null } }] }]);
  if (kind === "selectedRow") {
    const result = readRetainedWorkbookReference(repository, bound, { typeId: "roster", keys: ["Roster-reviewed"] });
    assert.deepEqual(result.reference.snapshot.rows[0]?.matches[0]?.values,
      [{ fieldId: "roster.code", value: "Roster-reviewed" }, { fieldId: "roster.status", value: null }]);
  }
});

it("pins a run on the selected version to the promoted revision and admits its writes only there", () => {
  using database = new DatabaseSync(":memory:");
  initializeWorkbookPredecessor(database);
  seedSpreadsheet(database, "Roster", 1);
  const reference = namedReference("Roster", 1);
  carry(database, reference);

  upgrade(database);

  const repository = createWorkbookLibraryRepository({ database, read: work => work(), mutate: work => work().result });
  const revision = repository.read("Roster")?.version;
  assert.ok(revision !== undefined);
  assert.deepEqual(retainedRows(database).map(({ contentRevision }) => contentRevision), [revision]);
  assert.equal(liveRunWorkbookReference(repository, reference).current.version, revision);
  const write = (expectedVersion: number) => WorkbookOperationSchema.parse({ operationId: "8d7c7a41-5e1f-4d43-9f0e-0b0d6f3a2c12", at: "2026-12-05T01:00:00.000Z",
    source: { kind: "run-reference", runId: QUEUED_RUN.envelope.runId, referenceDigest: "a".repeat(64),
      authority: { versionId: "pick-1", sheetId: "sheet", keyFieldId: "roster.code", requiredFields: ["roster.code", "roster.status"], writableFields: ["roster.status"] } },
    change: { kind: "patch", key: "Roster-reviewed", values: { "roster.status": "Filed" }, expectedVersion,
      selection: { sheetId: "sheet", rowId: "row", expectedVersion } } });
  assert.equal(admitsRunReferenceAuthority(database, "Roster", write(revision)), true);
  assert.equal(admitsRunReferenceAuthority(database, "Roster", write(revision + 1)), false);
  const receipt = repository.operation("Roster", write(revision));
  assert.equal(receipt.state, "applied");
  assert.equal(repository.read("Roster")?.version, revision + 1);
  assert.equal(repository.read("Roster")?.workbook.sheets[0].rows[1].cells[1].value, "Filed");
  assert.equal(repository.runVersion("Roster", "pick-1")?.workbook.sheets[0].rows[1].cells[1].value, null);
  assert.throws(() => liveRunWorkbookReference(repository, reference), { code: "WORKBOOK_VERSION_CONFLICT" });
});

it("keeps the retained copy and its workbook payload immutable", () => {
  using database = new DatabaseSync(":memory:");
  initializeWorkbookPredecessor(database);
  seedSpreadsheet(database, "Roster", 2);
  carry(database, namedReference("Roster", 1));

  upgrade(database);

  const [retained] = retainedRows(database);
  assert.ok(retained);
  assert.throws(() => database.prepare("UPDATE workbook_run_versions SET payload_json='{}'").run(), /workbook-evidence-immutable/u);
  assert.throws(() => database.prepare("DELETE FROM workbook_run_versions").run(), /workbook-evidence-immutable/u);
  assert.throws(() => database.exec("INSERT OR REPLACE INTO workbook_run_versions SELECT id,payload_json FROM workbook_run_versions"), /workbook-evidence-immutable/u);
  assert.equal(database.prepare(`SELECT 1 FROM workbook_library WHERE json_extract(payload_json,'$.workbookDigest')=?
    UNION ALL SELECT 1 FROM workbook_creations WHERE json_extract(payload_json,'$.workbookDigest')=?`)
    .get(retained.workbookDigest, retained.workbookDigest), undefined);
  assert.throws(() => database.prepare("DELETE FROM workbook_payloads WHERE digest=?").run(retained.workbookDigest), /workbook-payload-referenced/u);
});

it("refuses a missing carried row as corrupt storage", () => {
  using database = new DatabaseSync(":memory:");
  initializeWorkbookPredecessor(database);
  seedSpreadsheet(database, "Roster", 2);
  const reference = namedReference("Roster", 1);
  upgrade(database);
  carry(database, reference);

  assert.throws(() => readRetainedWorkbookReference(repositoryOf(database), reference, { typeId: "roster", keys: ["Roster-reviewed"] }),
    { code: "WORKBOOK_STORAGE_CORRUPT" });
});

it.each(["missing version", "missing snapshot", "multiple worksheets", "changed captured cell"] as const)("names the run and rolls back for %s", fault => {
  using database = new DatabaseSync(":memory:");
  initializeWorkbookPredecessor(database);
  seedSpreadsheet(database, "Roster", 1);
  const reference = namedReference(fault === "missing version" ? "Missing" : "Roster", 1);
  if (fault === "missing snapshot") database.prepare("UPDATE workbook_library_state SET payload_json=json_set(payload_json,'$.versions[1].snapshotId',?) WHERE id=?")
    .run(JSON.stringify(["Roster", "missing"]), "Roster");
  if (fault === "multiple worksheets") reference.value.snapshot.worksheets.push({ sheetId: "second", name: "Other" });
  if (fault === "changed captured cell") reference.value.snapshot.rows[0].matches[0].values["roster.status"] = "Edited";
  const { run, columns } = carry(database, reference);

  assert.throws(() => upgrade(database), {
    message: `workbook-no-versions-historical-reference-unresolvable: ${run.envelope.runId} (queued). The captured workbook version is unavailable or cannot be read.`,
  });
  assert.equal(lifecycleOf(database, run.envelope.runId), columns.lifecycle_json);
  assert.equal(database.prepare("SELECT count(*) AS count FROM workbook_library_snapshots").get()?.count, 3);
  assert.equal(database.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name='workbook_run_versions'").get()?.count, 0);
});

function schema64(database: DatabaseSync) {
  for (const migration of SQLITE_MIGRATIONS.filter(item => item.version <= 64)) {
    for (const sql of migration.statements) database.exec(sql);
  }
  database.exec(`PRAGMA application_id=${AUTHORITY_APPLICATION_ID}; PRAGMA user_version=64; PRAGMA foreign_keys=ON`);
  database.prepare("INSERT INTO database_states VALUES(1,64,0,?,NULL,'unbuilt',?,?)").run(NOW, UUID_2, UUID_3);
  const json = canonicalJsonStringify(workbook("Roster", "Original"));
  const digest = sha256Hex(json);
  database.prepare("INSERT INTO workbook_payloads VALUES(?,?)").run(digest, json);
  for (const versionId of ["first", "second"]) {
    database.prepare("INSERT INTO workbook_run_versions VALUES(?,?)").run(JSON.stringify(["Roster", versionId]),
      JSON.stringify({ libraryId: "Roster", versionId, workbookDigest: digest, contentRevision: null }));
  }
  return { digest, json };
}

function upgrade64(database: DatabaseSync) {
  database.exec("BEGIN EXCLUSIVE");
  try {
    inspectNativeAuthority(database, 64);
    applyAuthorityMigrationsAfter(database, 64, { now: NOW, captureFile: () => { throw new Error("unexpected capture"); } });
    database.prepare("UPDATE database_states SET schema_version=?").run(CURRENT_AUTHORITY_SCHEMA_VERSION);
    database.exec(`PRAGMA user_version=${CURRENT_AUTHORITY_SCHEMA_VERSION}`);
    inspectNativeAuthority(database);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function storedRecords(database: DatabaseSync) {
  return database.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'database_states' ORDER BY name")
    .all().map(({ name }) => [name, database.prepare(`SELECT * FROM "${String(name)}" ORDER BY 1`).all()]);
}

it("upgrades schema 64 without changing records and rejects replacement through either workbook identity", () => {
  using database = new DatabaseSync(":memory:");
  const { digest, json } = schema64(database);
  const oldRow = database.prepare("SELECT rowid FROM workbook_payloads WHERE digest=?").get(digest);
  assert.ok(oldRow);
  const before = storedRecords(database);
  upgrade64(database);
  assert.deepEqual(storedRecords(database), before);
  database.exec("PRAGMA recursive_triggers=OFF");
  assert.equal(database.prepare("PRAGMA recursive_triggers").get()?.recursive_triggers, 0);
  const replacement = canonicalJsonStringify(workbook("Other", "Replacement"));
  const different = sha256Hex(replacement);
  assert.notEqual(different, digest);
  assert.throws(() => database.prepare("INSERT OR REPLACE INTO workbook_payloads(rowid,digest,payload_json) VALUES(?,?,?)")
    .run(oldRow.rowid, different, replacement), /no column named rowid/u);
  assert.throws(() => database.prepare("INSERT OR REPLACE INTO workbook_payloads VALUES(?,?)").run(digest, replacement), /workbook-evidence-immutable/u);
  assert.throws(() => database.exec("INSERT OR REPLACE INTO workbook_run_versions(rowid,id,payload_json) VALUES(1,'other','{}')"), /no column named rowid/u);
  assert.equal(database.prepare("INSERT INTO workbook_payloads VALUES(?,?) ON CONFLICT(digest) DO NOTHING").run(digest, json).changes, 0);
  assert.deepEqual(storedRecords(database), before);
  assert.equal(repositoryOf(database).runVersion("Roster", "second")?.workbook.sheets[0].rows[1].cells[0].value, "Original");
});

it.each(["missing", "damaged"] as const)("refuses a %s retained payload before upgrading schema 64", fault => {
  using database = new DatabaseSync(":memory:");
  const { digest } = schema64(database);
  database.exec("PRAGMA recursive_triggers=OFF");
  if (fault === "missing") {
    const json = canonicalJsonStringify(workbook("Other", "Replacement"));
    database.prepare("INSERT OR REPLACE INTO workbook_payloads(rowid,digest,payload_json) VALUES(1,?,?)").run(sha256Hex(json), json);
  } else database.prepare("INSERT OR REPLACE INTO workbook_payloads VALUES(?,?)").run(digest, "{}");
  const before = storedRecords(database);
  assert.throws(() => upgrade64(database), fault === "missing" ? z.ZodError : { code: "WORKBOOK_STORAGE_CORRUPT" });
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 64);
  assert.deepEqual(storedRecords(database), before);
});

it.each(["delete", "move", "move version"] as const)("refuses a retained workbook %s through captured changes alone", fault => {
  using database = new DatabaseSync(":memory:");
  const { digest } = schema64(database);
  upgrade64(database);
  const cursor = changeLogHighWater(database);
  database.exec(`DROP TRIGGER workbook_payloads_retained; DROP TRIGGER workbook_payloads_immutable;
    DROP TRIGGER workbook_run_versions_immutable; DROP TRIGGER workbook_run_versions_retained`);
  if (fault === "delete") database.exec("DELETE FROM workbook_payloads");
  if (fault === "move") {
    const json = canonicalJsonStringify(workbook("Roster", "Moved"));
    database.prepare("UPDATE workbook_payloads SET digest=?,payload_json=?").run(sha256Hex(json), json);
  }
  if (fault === "move version") database.exec(`UPDATE workbook_run_versions SET id=json_array('Roster','third'),
    payload_json=json_set(payload_json,'$.versionId','third') WHERE json_extract(payload_json,'$.versionId')='first'`);
  const changes = readAuthorityChanges(database, cursor);
  assert.ok(changes.length);
  if (fault === "move version") {
    assert.deepEqual(changes[0].rowKey, ['["Roster","third"]']);
    assert.ok(changes[0].keys.includes('version:["Roster","first"]'));
    assert.ok(changes[0].keys.includes('version:["Roster","third"]'));
    assert.doesNotThrow(() => validateWorkbookLibrary(database));
    assert.throws(() => validateAuthorityChanges(database, changes, []), (error: unknown) =>
      error instanceof z.ZodError && error.issues[0]?.code === "invalid_type" && error.issues[0].path.length === 0);
    return;
  }
  if (fault === "move") assert.ok(changes[0].keys.includes(`payload:${digest}`));
  assert.throws(() => validateAuthorityChanges(database, changes, []), z.ZodError);
  assert.throws(() => validateWorkbookLibrary(database), z.ZodError);
});

it("checks both versions sharing a changed digest with an indexed lookup and skips unrelated versions", () => {
  using database = new DatabaseSync(":memory:");
  const { digest } = schema64(database);
  upgrade64(database);
  const cursor = changeLogHighWater(database);
  database.exec("DROP TRIGGER workbook_payloads_immutable; UPDATE workbook_payloads SET digest=digest");
  const changes = readAuthorityChanges(database, cursor);
  database.prepare("INSERT INTO workbook_run_versions VALUES('unrelated',?)").run(
    JSON.stringify({ libraryId: "Roster", versionId: "unrelated", workbookDigest: "0".repeat(64), contentRevision: null }));
  const scope = { payloadDigests: new Set([digest]), runVersionIds: new Set<string>() };
  assert.equal(validateWorkbookLibrary(database, { scope }), 4);
  using prepare = vi.spyOn(database, "prepare");
  assert.equal(validateAuthorityChanges(database, changes, []), "scoped");
  const lookups = prepare.mock.calls.map(([sql]) => sql).filter(sql => sql.includes("FROM workbook_run_versions"));
  assert.equal(lookups.length, 1);
  assert.throws(() => validateWorkbookLibrary(database));
  const plan = database.prepare(`EXPLAIN QUERY PLAN ${lookups[0]}`).all(digest);
  assert.ok(plan.some(row => String(row.detail).includes("SEARCH workbook_run_versions USING INDEX workbook_run_versions_digest")));
  database.exec(`DROP TRIGGER workbook_run_versions_immutable;
    UPDATE workbook_run_versions SET payload_json=json_set(payload_json,'$.libraryId','Other') WHERE json_extract(payload_json,'$.versionId')='second'`);
  assert.throws(() => validateAuthorityChanges(database, changes, []));
});

it("reports corruption when runVersion reads a matching digest for a workbook without sheets", () => {
  using database = new DatabaseSync(":memory:");
  schema64(database);
  upgrade64(database);
  const json = canonicalJsonStringify({ libraryId: "Roster" });
  const workbookDigest = sha256Hex(json);
  database.prepare("INSERT INTO workbook_payloads VALUES(?,?)").run(workbookDigest, json);
  database.prepare("INSERT INTO workbook_run_versions VALUES(?,?)").run(JSON.stringify(["Roster", "third"]),
    JSON.stringify({ libraryId: "Roster", versionId: "third", workbookDigest, contentRevision: null }));
  assert.throws(() => repositoryOf(database).runVersion("Roster", "third"), { code: "WORKBOOK_STORAGE_CORRUPT" });
});

it.each(["wrong hash", "noncanonical bytes"])("rechecks reused workbook content with %s", fault => {
  using database = new DatabaseSync(":memory:");
  const original = schema64(database);
  upgrade64(database);
  const spaced = "{ " + original.json.slice(1);
  const digest = fault === "wrong hash" ? original.digest : sha256Hex(spaced);
  if (fault === "wrong hash") {
    database.exec("DROP TRIGGER workbook_payloads_immutable");
    database.prepare("UPDATE workbook_payloads SET payload_json=?").run(canonicalJsonStringify(workbook("Roster", "Changed")));
  } else database.prepare("INSERT INTO workbook_payloads VALUES(?,?)").run(digest, spaced);
  const cursor = changeLogHighWater(database);
  database.prepare("INSERT INTO workbook_run_versions VALUES(?,?)").run(JSON.stringify(["Roster", "third"]),
    JSON.stringify({ libraryId: "Roster", versionId: "third", workbookDigest: digest, contentRevision: null }));
  const changes = readAuthorityChanges(database, cursor);
  assert.deepEqual(changes.map(change => change.table), ["workbook_run_versions"]);
  assert.throws(() => validateAuthorityChanges(database, changes, []), { code: "WORKBOOK_STORAGE_CORRUPT" });
  assert.throws(() => validateWorkbookLibrary(database), { code: "WORKBOOK_STORAGE_CORRUPT" });
});

it.each(["damage", "delete and reuse"])("refuses retained payload %s with the same error as a full read", fault => {
  using database = new DatabaseSync(":memory:");
  const { digest } = schema64(database);
  upgrade64(database);
  const cursor = changeLogHighWater(database);
  database.exec("DROP TRIGGER workbook_payloads_retained; DROP TRIGGER workbook_payloads_immutable");
  if (fault === "delete and reuse") {
    database.exec("DELETE FROM workbook_payloads");
    database.prepare("INSERT INTO workbook_payloads VALUES(?,?)").run(digest, "{}");
  } else database.exec("UPDATE workbook_payloads SET payload_json='{}'");
  const changes = readAuthorityChanges(database, cursor);
  assert.ok(changes.length);
  assert.throws(() => validateAuthorityChanges(database, changes, []), { code: "WORKBOOK_STORAGE_CORRUPT" });
  assert.throws(() => validateWorkbookLibrary(database), { code: "WORKBOOK_STORAGE_CORRUPT" });
});

it.each(["workbookDigest", "libraryId"])("rejects conflicting %s fields before upgrade, on insert and during admission", field => {
  using database = new DatabaseSync(":memory:");
  const { digest } = schema64(database);
  const json = canonicalJsonStringify(workbook(field === "libraryId" ? "Other" : "Roster", "Another"));
  const other = sha256Hex(json);
  database.prepare("INSERT INTO workbook_payloads VALUES(?,?)").run(other, json);
  const id = JSON.stringify(["Roster", "third"]);
  const version = JSON.stringify({ versionId: "third", contentRevision: null, libraryId: "Roster", workbookDigest: field === "libraryId" ? other : digest });
  const ambiguous = `{"${field}":"${field === "libraryId" ? "Other" : other}",${version.slice(1)}`;
  const insert = (target: DatabaseSync) => target.prepare("INSERT INTO workbook_run_versions VALUES(?,?)").run(id, ambiguous);
  insert(database);
  const before = storedRecords(database);
  assert.throws(() => upgrade64(database), { code: "WORKBOOK_STORAGE_CORRUPT" });
  assert.deepEqual(storedRecords(database), before);
  assert.throws(() => inspectNativeAuthority(database, 64), { code: "WORKBOOK_STORAGE_CORRUPT" });

  using current = new DatabaseSync(":memory:");
  schema64(current);
  upgrade64(current);
  current.prepare("INSERT INTO workbook_payloads VALUES(?,?)").run(other, json);
  assert.throws(() => insert(current), /workbook-version-ambiguous/u);
  current.exec("DROP TRIGGER workbook_run_versions_unambiguous");
  const cursor = changeLogHighWater(current);
  insert(current);
  assert.throws(() => validateAuthorityChanges(current, readAuthorityChanges(current, cursor), []), { code: "WORKBOOK_STORAGE_CORRUPT" });
  assert.throws(() => validateWorkbookLibrary(current), { code: "WORKBOOK_STORAGE_CORRUPT" });
});

it.each(["CREATE TEMP TABLE workbook_version_capture", "DROP TABLE workbook_run_versions", "INSERT INTO workbook_payloads SELECT"])(
  "reopens unchanged schema 64 after the rebuild fails at %s", statement => {
    using folder = mkdtempDisposableSync(join(tmpdir(), "workbook-rebuild-"));
    const path = join(folder.path, "store.sqlite");
    const before = (() => {
      using database = new DatabaseSync(path);
      schema64(database);
      const records = storedRecords(database);
      const metadata = database.prepare("SELECT * FROM database_states").all();
      const exec = database.exec.bind(database);
      using fault = vi.spyOn(database, "exec").mockImplementation(sql => {
        if (sql.startsWith(statement)) exec("SELECT * FROM missing_rebuild_source");
        exec(sql);
      });
      assert.throws(() => upgrade64(database), /no such table: missing_rebuild_source/u);
      assert.ok(fault.mock.calls.some(([sql]) => sql.startsWith(statement)));
      return { records, metadata };
    })();
    using reopened = new DatabaseSync(path);
    reopened.exec("PRAGMA foreign_keys=ON");
    assert.equal(reopened.prepare("PRAGMA user_version").get()?.user_version, 64);
    inspectNativeAuthority(reopened, 64);
    assert.deepEqual(reopened.prepare("SELECT * FROM database_states").all(), before.metadata);
    assert.deepEqual(storedRecords(reopened), before.records);
    upgrade64(reopened);
    assert.deepEqual(storedRecords(reopened), before.records);
  },
);

it.each(["intact", "missing payload"])("upgrades a schema-64 history archive only with intact workbook evidence (%s)", fault => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "workbook-archive-"));
  const sourcePath = join(directory.path, "source.sqlite");
  const path = join(directory.path, "history.sqlite");
  const binding = { installationId: UUID_2, profileId: UUID_3 };
  using source = new DatabaseSync(sourcePath);
  const { digest, json } = schema64(source);
  writeHistoryArchive(source, path, binding, { at: IsoInstantSchema.parse(NOW) });
  chmodSync(path, 0o600);
  {
    using archive = new DatabaseSync(path);
    archive.prepare("ATTACH DATABASE ? AS prior").run(sourcePath);
    archive.exec(`UPDATE history_header SET schema_version=64;
      CREATE TABLE workbook_library AS SELECT * FROM prior.workbook_library;
      CREATE TABLE workbook_creations AS SELECT * FROM prior.workbook_creations;
      CREATE TABLE workbook_payloads AS SELECT * FROM prior.workbook_payloads;
      CREATE TABLE workbook_run_versions AS SELECT * FROM prior.workbook_run_versions;
      CREATE TABLE authority_changes AS SELECT * FROM prior.authority_changes`);
    if (fault === "missing payload") archive.exec("DELETE FROM workbook_payloads");
  }
  upgrade64(source);
  const index = "SELECT sql FROM sqlite_schema WHERE name='commands_target_write_attempt_idx'";
  const nativeIndex = source.prepare(index).get();
  assert.ok(nativeIndex);
  const upgrade = () => checkStagedHistory(sourcePath, path, binding);
  if (fault === "missing payload") {
    assert.throws(upgrade, z.ZodError);
    using original = new DatabaseSync(path);
    assert.equal(original.prepare("SELECT schema_version FROM history_header").get()?.schema_version, 64);
    assert.equal(original.prepare(index).get(), undefined);
    assert.equal(original.prepare("SELECT count(rowid) AS rows FROM workbook_run_versions").get()?.rows, 2);
    return;
  }
  upgrade();
  using archive = new DatabaseSync(path);
  assert.equal(archive.prepare("SELECT schema_version FROM history_header").get()?.schema_version, CURRENT_AUTHORITY_SCHEMA_VERSION);
  assert.deepEqual(archive.prepare(index).get(), nativeIndex);
  assert.equal(archive.prepare("SELECT payload_json FROM workbook_payloads WHERE digest=?").get(digest)?.payload_json, json);
  const versions = "SELECT id,payload_json FROM workbook_run_versions ORDER BY id";
  assert.deepEqual(archive.prepare(versions).all(), source.prepare(versions).all());
  assert.throws(() => archive.exec("SELECT rowid FROM workbook_payloads"), /no such column: rowid/u);
  assert.throws(() => archive.exec("SELECT rowid FROM workbook_run_versions"), /no such column: rowid/u);
  assert.throws(() => archive.exec("DELETE FROM workbook_payloads"), /workbook-payload-referenced/u);
  assert.throws(() => archive.exec("DELETE FROM workbook_run_versions"), /workbook-evidence-immutable/u);
});
