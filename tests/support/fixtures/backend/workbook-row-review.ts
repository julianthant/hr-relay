import { z } from "zod";
import { RunWorkbookAllRowsReferenceSchema, SavedWorkbookSchema } from "../../../../src/models/dashboard/workbooks.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { OcrCanonicalInputSchema } from "../../../../src/models/workflows/ocr/input.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { bindOcrRoster } from "../../../../src/rules/spreadsheets/ocr-roster.js";
import { QUEUED_RUN } from "../phase1f-run-fixtures.js";
import { NOW } from "../phase1c-contract-fixtures.js";
import { WORKSHEET_ROW_CHOICE_GATE, WorksheetRowChoiceSchema } from "../../../../src/models/processing/workbooks/reference-choice.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../../../src/models/workflows/ocr/roster.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, defineWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";

const ROW_REVIEW_WORKFLOW_ID = "synthetic-row-review";
const { roster: rosterField, rosterChoice: rosterChoiceField } = OcrCanonicalInputSchema.shape;
export const RowReviewInputSchema = z.strictObject({
  batchLabel: z.string().min(1), roster: rosterField, rosterChoice: rosterChoiceField.default("not-required"),
});
const RowReviewCanonicalInput = defineCanonicalInput(RowReviewInputSchema,
  RowReviewInputSchema.extend({ rosterChoice: rosterChoiceField }), [{ batchLabel: "Synthetic batch", roster: null }]);
export const RowReviewResultSchema = z.strictObject({ batchLabel: z.string().min(1), choice: WorksheetRowChoiceSchema.nullable() });

export const rowReviewDescriptor = compileWorkflow(defineWorkflow({
  id: ROW_REVIEW_WORKFLOW_ID, version: 1, code: "srr", label: "Synthetic row review", icon: "FileScan", category: "documents",
  requiredWorkbookFields: [...OCR_ROSTER_FIELDS],
  workbookReference: { id: OCR_ROSTER_TYPE_ID, keyFieldId: "eid", mode: "all", writableFields: [] },
  input: RowReviewInputSchema, canonicalInput: RowReviewCanonicalInput, inputSubject: "none", surface: { shape: "single" },
  enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [],
  identity: { matchKey: input => input.batchLabel }, presentation: { title: input => input.batchLabel },
  scenarios: ["synthetic-row-review/conflicting-roster"], role: defineWorkflowRole({ kind: "standalone" }),
  steps: ({ gate, result }) => {
    const choice = gate({ id: WORKSHEET_ROW_CHOICE_GATE, label: "Choose roster rows", result: WorksheetRowChoiceSchema,
      when: { kind: "equals", of: { from: "input", path: "rosterChoice" }, value: "required" } }, []);
    return { steps: [[{ key: "roster-rows", label: "Roster rows" }, [choice]]],
      result: result(RowReviewResultSchema, [choice], ({ input, outputs }) => ({
        batchLabel: input.batchLabel, choice: outputs[WORKSHEET_ROW_CHOICE_GATE] ?? null,
      })) };
  },
})).descriptor;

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
  const input = RowReviewInputSchema.parse({ batchLabel: "Synthetic batch", roster, rosterChoice: "required" });
  const run = RunRecordSchema.parse({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope, workflow: ROW_REVIEW_WORKFLOW_ID },
    input: { ...QUEUED_RUN.input, parsed: { protectedBindings: [], schemaHash: deriveSchemaHash(RowReviewCanonicalInput, "output"), value: input },
      workbookReferences: [bound] },
    lifecycle: { state: "parked-gate", gateId: WORKSHEET_ROW_CHOICE_GATE, parkedAt: NOW, resumeAt: WORKSHEET_ROW_CHOICE_GATE } });
  const book = SavedWorkbookSchema.parse({ libraryId: "roster", version, createdAt: NOW, savedAt: NOW,
    workbook: { libraryId: "roster", name: "Roster", themes: [], hasFormulas: false, sheets: [{ id: "people", name: "People", width: 2, hidden: [],
      rows: rows.map(row => ({ id: row.key, cells: Object.values(row.matches[0].values).map(value => ({ value })) })) }] } });
  return { run, book };
}
