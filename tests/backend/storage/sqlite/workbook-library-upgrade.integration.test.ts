import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { z } from "zod";
import { applyAuthorityMigrationsAfter } from "../../../../src/backend/storage/sqlite/authority-upgrades.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { runRecordFromRow } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { createWorkbookLibraryRepository } from "../../../../src/backend/storage/sqlite/workbook-library-repository.js";
import { admitsRunReferenceAuthority } from "../../../../src/backend/storage/sqlite/workbook-library-upgrade.js";
import { liveRunWorkbookReference, readRetainedWorkbookReference } from "../../../../src/backend/workbooks/carried-run-references.js";
import { parseRunWorkbookReference, WorkbookOperationSchema } from "../../../../src/models/dashboard/workbooks.js";
import { RunRecordBeforePauseOriginSchema } from "../../../../src/models/run/record.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { initializeWorkbookPredecessor, insertRun, namedReference, seedSpreadsheet, upgrade, workbookCarryLifecycles } from "../../../support/fixtures/storage/workbook-no-versions.js";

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
