import { HISTORICAL_WORKBOOK_SCHEMA_HASHES, RunWorkbookNamedReferenceSchema } from "../../../../src/models/dashboard/workbooks-historical.js";
import { sequentialIdFactory } from "../phase1f-run-fixtures.js";
import type { EditableWorkbookWire } from "../../../../src/models/dashboard/workbooks.js";

export const historicalWorkbookReference = {
  schemaHash: HISTORICAL_WORKBOOK_SCHEMA_HASHES.namedKeyed,
  value: RunWorkbookNamedReferenceSchema.parse({
    request: { typeId: "roster", libraryId: "Roster", versionId: "pick-1", keys: ["row"], fields: ["roster.code"] },
    snapshot: { libraryId: "Roster", version: 1, versionId: "pick-1", versionName: "Review 2",
      worksheets: [{ sheetId: "sheet", name: "People" }],
      type: { id: "roster", name: "Roster", keyFieldId: "roster.code", fields: ["roster.code"], defaultWorkbookId: "Roster" },
      rows: [{ key: "row", state: "matched", matches: [{ sheetId: "sheet", rowId: "row", values: { "roster.code": "row" } }] }],
    },
  }),
};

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
