import type { DatabaseSync } from "node:sqlite";
import { applyAuthorityMigrationsAfter } from "../../../../src/backend/storage/sqlite/authority-upgrades.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { payloadJson } from "../../../../src/backend/storage/sqlite/workbook-storage-shared.js";
import { WORKBOOK_NO_VERSIONS_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { RunRecordBeforePauseOriginSchema, RunStateSchema, type PredecessorRunRecord } from "../../../../src/models/run/record.js";
import { CONFIG_SNAPSHOT } from "../phase1c-contract-fixtures.js";
import { HISTORICAL_WORKBOOK_SCHEMA_HASHES, RunWorkbookNamedAllRowsReferenceSchema, RunWorkbookNamedReferenceSchema, RunWorkbookSelectedRowReferenceSchema } from "../../../../src/models/dashboard/workbooks-historical.js";
import { sequentialIdFactory, WORKER_ID } from "../phase1f-run-fixtures.js";
import type { EditableWorkbookWire } from "../../../../src/models/dashboard/workbooks.js";

export function predecessorWorkbookEdits(priorWorkbook: EditableWorkbookWire, at: string) {
  const { uuid } = sequentialIdFactory();
  const libraryId = priorWorkbook.libraryId, actorId = "local-operator", ownerRevision = { version: 2, revision: 4 };
  const profileId = uuid(), conversationId = uuid(), attachment = { id: uuid(), sha256: "a".repeat(64) };
  const versionLocation = { kind: "version", versionId: "pick-1" };
  const workbookLocation = { kind: "workbook" };
  const selected = { id: "pick-1", name: "Reviewed", sourceVersionId: "pick-0" };
  const cases = [
    { command: "create-version", location: versionLocation, prior: null, next: selected },
    { command: "delete-version", location: versionLocation, prior: selected, next: null },
    { command: "save", location: workbookLocation, prior: 1, next: 2, attachment: { ...attachment, priorSelectedVersionId: "pick-0" } },
    { command: "save", location: workbookLocation, prior: 1, next: 2, attachment: { ...attachment, priorWorkbook } },
    { command: "save", location: { kind: "cell", sheetId: "sheet", rowId: "row", column: 0 }, prior: "Before", next: "After" },
  ];
  const [created, deleted, legacySave, saved, cell] = cases.map((details, index) => ({ id: uuid(), actorId, committedAt: at,
    turn: { conversationId, profileId, messageId: uuid(), ordinal: index + 1, acceptedRevision: index + 2, acceptedAt: at, epoch: 1, proposalAnswer: null },
    label: "Spreadsheet edit", details: { ...details, kind: "spreadsheets", libraryId, ownerRevision },
  }));
  return { created, deleted, legacySave, saved, cell, attachment, workbookLocation };
}

export const originalAt = "2026-11-01T00:00:00.000Z";
const upgradeAt = "2026-12-04T01:00:00.000Z";
const sourceVersion = WORKBOOK_NO_VERSIONS_SCHEMA_VERSION - 1;
const carriedAt = "2026-11-02T00:00:00.000Z";
const claim = { workerId: WORKER_ID, claimedAt: carriedAt, heartbeatAt: carriedAt };
const nonterminal = RunStateSchema.exclude(["terminal"]);
const carryStates: Record<typeof nonterminal.options[number], object> = {
  queued: { lifecycle: { state: "queued" } },
  claimed: { lifecycle: { state: "claimed", ...claim }, claimGeneration: 1 },
  validating: { lifecycle: { state: "validating", ...claim }, claimGeneration: 1 },
  running: { lifecycle: { state: "running", ...claim, currentNodeId: "workbook-row" }, claimGeneration: 1 },
  "parked-gate": { lifecycle: { state: "parked-gate", gateId: "workbook-row", resumeAt: "workbook-row", parkedAt: carriedAt }, claimGeneration: 1 },
  "parked-write": { lifecycle: { state: "parked-write", writeIntentId: "8d7c7a41-5e1f-4d43-9f0e-0b0d6f3a2c10",
    intentGeneration: 1, parkedAt: carriedAt, code: "unknown", message: "Write readback is unknown." }, claimGeneration: 1 },
};
export const workbookCarryLifecycles = [...nonterminal.options.map(label => ({ label, fields: carryStates[label] })), {
  label: "paused", fields: { ...carryStates.queued, pause: { state: "paused", commandId: "8d7c7a41-5e1f-4d43-9f0e-0b0d6f3a2c11",
    requestedAt: carriedAt, pausedAt: carriedAt } },
}];

export function initializeWorkbookPredecessor(database: DatabaseSync) {
  for (const migration of SQLITE_MIGRATIONS.filter(item => item.version <= sourceVersion)) {
    for (const statement of migration.statements) database.exec(statement);
  }
}

export function seedWorkbookRunVersion(database: DatabaseSync) {
  return database.prepare(`INSERT INTO workbook_run_versions(id,payload_json)
    SELECT json_array(id,'retained-fixture'),json_object('libraryId',id,'versionId','retained-fixture',
      'workbookDigest',json_extract(payload_json,'$.workbookDigest'),'contentRevision',NULL)
    FROM workbook_library ORDER BY id LIMIT 1`).run().changes;
}

export function workbook(libraryId: string, value: string) {
  return { name: libraryId, libraryId, themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: "People",
    width: 2, hidden: [], rows: [{ id: "header", cells: [{ value: "Code" }, { value: "Status" }] }, { id: "row", cells: [{ value }, { value: null }] }],
    columnBindings: [
      { id: "code", sourceColumn: 0, sourceHeader: "Code", fieldId: "roster.code", basis: "header" as const },
      { id: "status", sourceColumn: 1, sourceHeader: "Status", fieldId: "roster.status", basis: "header" as const },
    ],
  }, { id: "second", name: "Other", width: 1, hidden: [], rows: [{ id: "header", cells: [{ value: "Other" }] }] }] };
}

export function seedSpreadsheet(database: DatabaseSync, libraryId: string, selected: number) {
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

export function upgrade(database: DatabaseSync) {
  database.exec("BEGIN EXCLUSIVE");
  try {
    applyAuthorityMigrationsAfter(database, sourceVersion, { now: upgradeAt, captureFile: () => { throw new Error("capture unexpected"); } });
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function namedReference(libraryId: string, index: number, kind: "namedKeyed" | "namedAll" | "selectedRow" = "namedKeyed") {
  const versionId = `pick-${index}`, key = `${libraryId}-${["initial", "reviewed", "exported"][index]}`;
  const fields = ["roster.code", "roster.status"];
  const request = { typeId: "roster", libraryId, versionId, fields };
  const selectedRow = { sheetId: "sheet", rowId: "row" };
  const snapshot = { libraryId, version: 1, versionId, versionName: `Review ${index + 1}`, worksheets: [{ sheetId: "sheet", name: "People" }],
    type: { id: "roster", name: "Roster", keyFieldId: "roster.code", fields, defaultWorkbookId: libraryId },
    rows: [{ key, state: "matched", matches: [{ ...selectedRow, values: { "roster.code": key, "roster.status": null } }] }] };
  const schemaHash = HISTORICAL_WORKBOOK_SCHEMA_HASHES[kind];
  if (kind === "namedAll") return { schemaHash, value: RunWorkbookNamedAllRowsReferenceSchema.parse({ request: { ...request, mode: "all", expectedVersion: 1 }, snapshot }) };
  if (kind === "selectedRow") return { schemaHash, value: RunWorkbookSelectedRowReferenceSchema.parse({ request: { ...request, keys: [key], selectedRow }, snapshot }) };
  return { schemaHash, value: RunWorkbookNamedReferenceSchema.parse({ request: { ...request, keys: [key] }, snapshot }) };
}

export function insertRun(database: DatabaseSync, run: PredecessorRunRecord) {
  database.prepare("INSERT OR IGNORE INTO settings_snapshots(id,revision,fingerprint,payload_json,captured_at) VALUES(?,?,?,?,?)")
    .run(CONFIG_SNAPSHOT.configSnapshotId, CONFIG_SNAPSHOT.revision, CONFIG_SNAPSHOT.fingerprint, JSON.stringify(CONFIG_SNAPSHOT), CONFIG_SNAPSHOT.capturedAt);
  const columns = runRecordColumns(run, RunRecordBeforePauseOriginSchema), names = Object.keys(columns);
  database.prepare(`INSERT INTO runs(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`).run(...Object.values(columns));
  return columns;
}
