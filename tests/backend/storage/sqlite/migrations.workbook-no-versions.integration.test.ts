import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { AssistantAppliedEditRowSchema } from "../../../../src/backend/storage/sqlite/assistant-applied-edits.js";
import { createWorkbookLibraryRepository, validateWorkbookLibrary } from "../../../../src/backend/storage/sqlite/workbook-library-repository.js";
import { encodeSavedWorkbook } from "../../../../src/models/dashboard/workbooks.js";
import { initializeWorkbookPredecessor, originalAt, predecessorWorkbookEdits, seedRemovedWorksheetSave, seedSettledOmission, seedSpreadsheet, upgrade, workbook } from "../../../support/fixtures/storage/workbook-no-versions.js";

it("promotes each spreadsheet's selected content and removes the named snapshot and history tables", () => {
  using database = new DatabaseSync(":memory:");
  initializeWorkbookPredecessor(database);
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
  using database = new DatabaseSync(":memory:");
  initializeWorkbookPredecessor(database);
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
  using database = new DatabaseSync(":memory:");
  initializeWorkbookPredecessor(database);
  seedSpreadsheet(database, "Roster", 1);
  database.prepare("INSERT INTO workbook_operations(workbook_id,operation_id,digest,request_json) VALUES(?,?,?,?)")
    .run("Roster", "pending", "a".repeat(64), "{}");
  assert.throws(() => upgrade(database), /workbook-no-versions-unsettled-operation/u);
  assert.equal(database.prepare("SELECT receipt_json FROM workbook_operations").get()?.receipt_json, null);
  assert.equal(database.prepare("SELECT count(*) AS count FROM workbook_library_snapshots").get()?.count, 3);
});

it("upgrades schema 58 with a settled General Sync that appended an omitted owned column", () => {
  using database = new DatabaseSync(":memory:");
  initializeWorkbookPredecessor(database);
  const id = "Settled omission";
  const { record, journal, ownership, witness } = seedSettledOmission(database, id);

  upgrade(database);

  const repository = createWorkbookLibraryRepository({ database, read: work => work(), mutate: () => { throw new Error("read-only proof"); } });
  const current = repository.read(id);
  assert.ok(current);
  assert.deepEqual(encodeSavedWorkbook(current), record);
  assert.deepEqual(repository.journal(id), journal);
  const replay = database.prepare("SELECT ownership_json, sync_context_json FROM workbook_library WHERE id=?").get(id);
  assert.ok(typeof replay?.ownership_json === "string" && typeof replay.sync_context_json === "string");
  assert.deepEqual(JSON.parse(replay.ownership_json), ownership);
  assert.deepEqual(JSON.parse(replay.sync_context_json), { captured: true, witnesses: [witness] });
  assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
});

it("upgrades schema 58 with a settled save removing a populated worksheet", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-workbook-removal-")), file = join(root, "authority.sqlite");
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(file);
    initializeWorkbookPredecessor(database);
    const id = "Removed worksheet";
    const { record, ownership, receipt } = seedRemovedWorksheetSave(database, id);
    validateWorkbookLibrary(database, { version: 58 });
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);

    upgrade(database);

    database.close();
    database = undefined;
    database = new DatabaseSync(file, { readOnly: true });
    validateWorkbookLibrary(database);
    const repository = createWorkbookLibraryRepository({ database, read: work => work(), mutate: () => { throw new Error("read-only proof"); } });
    const current = repository.read(id);
    assert.ok(current);
    assert.deepEqual(encodeSavedWorkbook(current), record);
    assert.deepEqual(repository.journal(id), [receipt]);
    const replay = database.prepare("SELECT ownership_json, sync_context_json FROM workbook_library WHERE id=?").get(id);
    assert.ok(typeof replay?.ownership_json === "string" && typeof replay.sync_context_json === "string");
    assert.deepEqual(JSON.parse(replay.ownership_json), ownership);
    assert.deepEqual(JSON.parse(replay.sync_context_json), { captured: false, witnesses: [] });
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    database?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["malformed", "missing", "added"] as const)("refuses %s removed-worksheet ownership during schema 58 upgrade", kind => {
  using database = new DatabaseSync(":memory:");
  initializeWorkbookPredecessor(database);
  const id = "Removed worksheet";
  const { ownership } = seedRemovedWorksheetSave(database, id);
  validateWorkbookLibrary(database, { version: 58 });

  const { '["sheet","row","roster.status"]': owner, ...remaining } = ownership;
  const tampered = {
    malformed: { ...remaining, "invalid-ownership-address": owner },
    missing: remaining,
    added: { ...ownership, '["sheet","absent-row","roster.status"]': owner },
  };
  assert.equal(database.prepare("UPDATE workbook_library SET ownership_json=? WHERE id=?")
    .run(JSON.stringify(tampered[kind]), id).changes, 1);
  const librarySql = "SELECT * FROM workbook_library ORDER BY id";
  const snapshotsSql = "SELECT * FROM workbook_library_snapshots ORDER BY id";
  const library = database.prepare(librarySql).all();
  const snapshots = database.prepare(snapshotsSql).all();

  assert.throws(() => upgrade(database), { code: "WORKBOOK_STORAGE_CORRUPT" });
  assert.deepEqual(database.prepare(librarySql).all(), library);
  assert.deepEqual(database.prepare(snapshotsSql).all(), snapshots);
});

it("marks version-era undo entries unproved and preserves entries with prior content", () => {
  using database = new DatabaseSync(":memory:");
  initializeWorkbookPredecessor(database);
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
