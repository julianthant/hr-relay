import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { applyAuthorityMigrationsAfter } from "../../../../src/backend/storage/sqlite/authority-upgrades.js";
import { AssistantAppliedEditRowSchema } from "../../../../src/backend/storage/sqlite/assistant-applied-edits.js";
import { runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { WORKBOOK_NO_VERSIONS_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { createWorkbookLibraryRepository } from "../../../../src/backend/storage/sqlite/workbook-library-repository.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { payloadJson } from "../../../../src/backend/storage/sqlite/workbook-storage-shared.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { historicalWorkbookReference, predecessorWorkbookEdits } from "../../../support/fixtures/storage/workbook-no-versions.js";

const originalAt = "2026-11-01T00:00:00.000Z";
const upgradeAt = "2026-12-04T01:00:00.000Z";
const sourceVersion = WORKBOOK_NO_VERSIONS_SCHEMA_VERSION - 1;

function predecessor() {
  const database = new DatabaseSync(":memory:");
  for (const migration of SQLITE_MIGRATIONS.filter(item => item.version <= sourceVersion)) {
    for (const statement of migration.statements) database.exec(statement);
  }
  return database;
}

function workbook(libraryId: string, value: string) {
  return { name: libraryId, libraryId, themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: "People",
    width: 1, hidden: [], rows: [{ id: "header", cells: [{ value: "Code" }] }, { id: "row", cells: [{ value }] }],
  }] };
}

function seedSpreadsheet(database: DatabaseSync, libraryId: string, selected: number) {
  const revision = 1, contents = ["initial", "reviewed", "exported"].map(value => `${libraryId}-${value}`);
  const master = { libraryId, version: revision, createdAt: originalAt, savedAt: originalAt, workbook: workbook(libraryId, contents[0]) };
  const masterPayload = payloadJson(database, master);
  database.prepare("INSERT INTO workbook_library(id,version,created_at,saved_at,payload_json) VALUES (?,?,?,?,?)")
    .run(libraryId, revision, originalAt, originalAt, masterPayload);
  database.prepare("INSERT INTO workbook_creations(id,payload_json) VALUES (?,?)").run(libraryId, masterPayload);
  const versions = contents.map((value, index) => {
    const id = `pick-${index}`, snapshotId = JSON.stringify([libraryId, id]);
    const snapshot = { id: snapshotId, libraryId, workbook: { ...workbook(libraryId, value), name: "Prior label" } };
    database.prepare("INSERT INTO workbook_library_snapshots(id,workbook_id,payload_json) VALUES (?,?,?)")
      .run(snapshotId, libraryId, payloadJson(database, snapshot));
    return { id, snapshotId, name: `Review ${index + 1}`, version: revision, savedAt: originalAt, source: "operator" };
  });
  database.prepare("INSERT INTO workbook_library_state(id,payload_json) VALUES (?,?)").run(libraryId, JSON.stringify({
    libraryId, revision: 4, selectedVersionId: versions[selected].id, removed: false, pinned: true, tags: ["Fixture"], origin: { kind: "local" }, versions,
  }));
  return { expected: contents[selected], revision };
}

function upgrade(database: DatabaseSync) {
  database.exec("BEGIN EXCLUSIVE");
  try {
    applyAuthorityMigrationsAfter(database, sourceVersion, { now: upgradeAt, captureFile: () => { throw new Error("capture unexpected"); } });
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

it("promotes each spreadsheet's selected content and removes the named snapshot and history tables", () => {
  using database = predecessor();
  const first = seedSpreadsheet(database, "First roster", 1);
  const second = seedSpreadsheet(database, "Second roster", 2);
  upgrade(database);
  const repository = createWorkbookLibraryRepository({ database, read: work => work(), mutate: () => { throw new Error("read-only proof"); } });
  for (const [id, before] of [["First roster", first], ["Second roster", second]] as const) {
    const current = repository.read(id);
    assert.ok(current);
    assert.equal(current.workbook.sheets[0].rows[1].cells[0].value, before.expected);
    assert.ok(current.version > before.revision);
    assert.equal(current.workbook.name, id);
    const { pinned, tags, ...state } = repository.libraryState(id);
    assert.equal(pinned, true);
    assert.deepEqual(tags, ["Fixture"]);
    assert.equal(Object.hasOwn(state, "selectedVersionId"), false);
    assert.equal(Object.hasOwn(state, "versions"), false);
  }
  const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => row.name);
  assert.equal(tables.includes("workbook_library_snapshots"), false);
  assert.equal(tables.includes("workbook_library_history"), false);
  assert.equal(database.prepare("SELECT count(*) AS count FROM workbook_payloads").get()?.count, 4);
  assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
});

it("refuses a cross-spreadsheet selection and rolls back the schema and content", () => {
  using database = predecessor();
  seedSpreadsheet(database, "First roster", 1);
  seedSpreadsheet(database, "Second roster", 2);
  const before = database.prepare("SELECT * FROM workbook_library ORDER BY id").all();
  database.prepare("UPDATE workbook_library_state SET payload_json=json_set(payload_json,'$.versions[1].snapshotId',?) WHERE id=?")
    .run(JSON.stringify(["Second roster", "pick-2"]), "First roster");
  assert.throws(() => upgrade(database), { code: "WORKBOOK_STORAGE_CORRUPT" });
  assert.deepEqual(database.prepare("SELECT * FROM workbook_library ORDER BY id").all(), before);
  assert.equal(database.prepare("SELECT count(*) AS count FROM workbook_library_snapshots").get()?.count, 6);
});

it("retains pending workbook admission and refuses the upgrade while its receipt is unsettled", () => {
  using database = predecessor();
  seedSpreadsheet(database, "Roster", 1);
  database.prepare("INSERT INTO workbook_operations(workbook_id,operation_id,digest,request_json) VALUES(?,?,?,?)")
    .run("Roster", "pending", "a".repeat(64), "{}");
  assert.throws(() => upgrade(database), /workbook-no-versions-unsettled-operation/u);
  assert.equal(database.prepare("SELECT receipt_json FROM workbook_operations").get()?.receipt_json, null);
  assert.equal(database.prepare("SELECT count(*) AS count FROM workbook_library_snapshots").get()?.count, 3);
});

it("marks version-era undo entries unproved and preserves entries with prior content", () => {
  using database = predecessor();
  const { created, deleted, legacySave, saved, cell, attachment, workbookLocation } =
    predecessorWorkbookEdits(workbook("Roster", "Before"), originalAt);
  const insert = database.prepare("INSERT INTO assistant_applied_edits(id,accepted_message_id,committed_at,payload_json) VALUES(?,?,?,?)");
  for (const edit of [created, deleted, legacySave, saved, cell]) {
    insert.run(edit.id, edit.turn.messageId, edit.committedAt, JSON.stringify(edit));
  }

  upgrade(database);

  const byId = database.prepare("SELECT * FROM assistant_applied_edits WHERE id=?");
  for (const [edit, extra] of [[created, {}], [deleted, {}], [legacySave, { attachment }]] as const) {
    const row = AssistantAppliedEditRowSchema.parse(byId.get(edit.id));
    assert.deepEqual(row.payload_json, { ...edit, details: {
      kind: "spreadsheets", command: "prior-unproved", libraryId: edit.details.libraryId, ownerRevision: edit.details.ownerRevision,
      location: workbookLocation, prior: null, next: null, ...extra,
    } });
  }
  for (const edit of [saved, cell]) {
    const row = byId.get(edit.id);
    assert.equal(row?.payload_json, JSON.stringify(edit));
    AssistantAppliedEditRowSchema.parse(row);
  }
});

it("refuses to drop historical spreadsheet content while its captured run is queued", () => {
  using database = predecessor();
  seedSpreadsheet(database, "Roster", 1);
  database.prepare("INSERT INTO settings_snapshots(id,revision,fingerprint,payload_json,captured_at) VALUES(?,?,?,?,?)")
    .run(CONFIG_SNAPSHOT.configSnapshotId, CONFIG_SNAPSHOT.revision, CONFIG_SNAPSHOT.fingerprint, JSON.stringify(CONFIG_SNAPSHOT), CONFIG_SNAPSHOT.capturedAt);
  const run = RunRecordSchema.parse({ ...QUEUED_RUN, input: { ...QUEUED_RUN.input, workbookReferences: [historicalWorkbookReference] } });
  const columns = runRecordColumns(run);
  const names = Object.keys(columns);
  database.prepare(`INSERT INTO runs(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`).run(...Object.values(columns));

  assert.throws(() => upgrade(database), /workbook-no-versions-active-historical-reference/u);
  assert.equal(database.prepare("SELECT lifecycle_json FROM runs WHERE id=?").get(run.envelope.runId)?.lifecycle_json, columns.lifecycle_json);
  assert.equal(database.prepare("SELECT count(*) AS count FROM workbook_library_snapshots").get()?.count, 3);
  assert.equal(database.prepare("SELECT count(*) AS count FROM pragma_table_info('workbook_library') WHERE name='sync_context_json'").get()?.count, 0);
});
