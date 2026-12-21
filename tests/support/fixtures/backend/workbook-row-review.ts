import { RunWorkbookAllRowsReferenceSchema, SavedWorkbookSchema } from "../../../../src/models/dashboard/workbooks.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { OCR_INPUT_EXAMPLE, OcrCanonicalInputSchema } from "../../../../src/models/workflows/ocr/input.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { bindOcrRoster } from "../../../../src/rules/spreadsheets/ocr-roster.js";
import { QUEUED_RUN } from "../phase1f-run-fixtures.js";
import { NOW } from "../phase1c-contract-fixtures.js";
import { WORKSHEET_ROW_CHOICE_GATE } from "../../../../src/models/processing/workbooks/reference-choice.js";

export function workbookRowReviewFixture(version = 4) {
  const rows = [true, "Example, Blair"].map((fullName, index) => ({
    key: String(index), state: "matched", matches: [{ sheetId: "people", rowId: String(index), values: { eid: "10000001", fullName } }],
  }));
  const reference = RunWorkbookAllRowsReferenceSchema.parse({
    request: { typeId: "ocr-roster", libraryId: "roster", expectedVersion: version, sheetId: "people", mode: "all", fields: ["eid", "fullName"] },
    snapshot: { libraryId: "roster", version, type: { id: "ocr-roster", name: "Roster", keyFieldId: "eid",
      fields: ["eid", "fullName"], defaultWorkbookId: "roster" }, worksheets: [{ sheetId: "people", name: "People" }], rows },
  });
  const bound = { schemaHash: deriveSchemaHash(RunWorkbookAllRowsReferenceSchema, "output"), value: reference };
  const { roster } = bindOcrRoster([bound], NOW);
  const input = OcrCanonicalInputSchema.parse({ ...OCR_INPUT_EXAMPLE, roster, rosterChoice: "required" });
  const run = RunRecordSchema.parse({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope, workflow: "synthetic-row-review" },
    input: { ...QUEUED_RUN.input, parsed: { protectedBindings: [], schemaHash: deriveSchemaHash(OcrCanonicalInputSchema, "output"), value: input },
      workbookReferences: [bound] },
    lifecycle: { state: "parked-gate", gateId: WORKSHEET_ROW_CHOICE_GATE, parkedAt: NOW, resumeAt: WORKSHEET_ROW_CHOICE_GATE } });
  const book = SavedWorkbookSchema.parse({ libraryId: "roster", version, createdAt: NOW, savedAt: NOW,
    workbook: { libraryId: "roster", name: "Roster", themes: [], hasFormulas: false, sheets: [{ id: "people", name: "People", width: 2, hidden: [],
      rows: rows.map(row => ({ id: row.key, cells: Object.values(row.matches[0].values).map(value => ({ value })) })) }] } });
  return { run, book };
}
