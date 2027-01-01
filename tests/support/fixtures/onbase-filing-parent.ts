import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { EMERGENCY_CONTACT_MEMBER_EXAMPLE, EmergencyContactMemberCanonicalInput,
  EmergencyContactMemberInputSchema } from "../../../src/models/workflows/emergency-contact-member/input.js";
import { ONBASE_EXAMPLE_INPUT, OnbaseInputSchema } from "../../../src/models/systems/onbase/import-document.js";
import { defineWorkflowRole } from "../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, defineWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { emergencyContactMemberWorkflow } from "../../../src/workflows/emergency-contact-member/workflow.js";

const filingGroup = emergencyContactMemberWorkflow.steps.find(([group]) => group.key === "onbase-filing");
assert.ok(filingGroup);
const [filing] = filingGroup[1];
assert.ok(filing?.kind === "delegate" && filing.id === "onbase-filing");
assert.equal(filingGroup[1].length, 1);
assert.deepEqual(filing.references, []);

export const onbaseFilingParent = compileWorkflow(defineWorkflow({
  id: "synthetic-onbase-filing-parent", version: 1, code: "sof", label: "Synthetic OnBase filing parent", icon: "Upload", category: "documents",
  summary: "Test-only parent for focused OnBase executor coverage with the unchanged Emergency Contact filing delegate.",
  requiredWorkbookFields: [], workbookCheck: { id: "reference-check", keyFieldId: "eid" }, input: EmergencyContactMemberInputSchema, canonicalInput: EmergencyContactMemberCanonicalInput,
  inputSubject: "eid", surface: { shape: "operation-member" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [],
  role: defineWorkflowRole({ kind: "composition" }),
  identity: { matchKey: input => `${input.approval.sourceRunId}:${input.record.recordId}` },
  presentation: { title: () => "Synthetic OnBase filing" }, scenarios: ["synthetic-onbase-filing/executor"],
  rows: [
    { key: "onbase-filing", label: "Delegate filing", members: [{ step: "onbase-filing" }], target: { step: "onbase-filing" } },
    { key: "reference-check", label: "Check filing reference", members: [{ workflow: "onbase", step: "reference-check" }] },
    { key: "source-page", label: "Prepare source page", members: [{ workflow: "onbase", step: "source-page" }],
      target: { workflow: "onbase", step: "source-page" } },
    { key: "import-document", label: "Import document", members: [{ workflow: "onbase", step: "import-document" }],
      target: { workflow: "onbase", step: "import-document" } },
  ],
  steps: author => ({ steps: [filingGroup], result: author.result(z.strictObject({ state: z.literal("settled") }), [filing], (): { state: "settled" } => ({ state: "settled" })) }),
}));

export function syntheticOnbaseFilingInput(input: ReturnType<typeof OnbaseInputSchema.parse>) {
  return EmergencyContactMemberInputSchema.parse({ ...EMERGENCY_CONTACT_MEMBER_EXAMPLE,
    approval: { ...EMERGENCY_CONTACT_MEMBER_EXAMPLE.approval, sourceRunId: randomUUID() },
    record: { ...EMERGENCY_CONTACT_MEMBER_EXAMPLE.record, assertedEid: input.ucpathId },
    document: input.document, sourcePage: input.sourcePage,
  });
}

export const onbaseFilingReferenceWorkbook = {
  name: "Synthetic filing reference", themes: [], hasFormulas: false,
  sheets: [{ id: "sheet", name: "Synthetic people", width: 2, hidden: [], headerRow: 1,
    columnBindings: ["eid", "fullName"].map((fieldId, index) => ({ id: `column-${String(index)}`,
      sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
    rows: [{ id: "header", cells: [{ value: "eid" }, { value: "fullName" }] },
      { id: "person", cells: [{ value: ONBASE_EXAMPLE_INPUT.ucpathId }, { value: "Example, Alex" }] }],
  }],
};
