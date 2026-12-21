import assert from "node:assert/strict";
import { it } from "vitest";
import { ReadApprovedOcrRecords } from "../../../src/models/processing/ocr/read-approved-records.js";
import { ReadWorkbookReference } from "../../../src/models/processing/workbooks/read-reference.js";
import { ReadI9CheckPeople } from "../../../src/models/workflows/i9-check-start/read-people.js";
import { ReadI9CheckRequests } from "../../../src/models/workflows/i9-check-start/read-requests.js";
import { ReadI9CheckAccounting } from "../../../src/models/workflows/i9-check-start/read-accounting.js";
import { ReadI9CheckRows } from "../../../src/models/workflows/i9-check-start/read-rows.js";
import { ReadI9CheckPublication } from "../../../src/models/workflows/i9-check-start/read-publication.js";
import { I9_CHECK_START_EXAMPLE } from "../../../src/models/workflows/i9-check/start.js";
import { evidenceLeaves, classifyEvidenceLeaf, redactEvidenceLeaf, type EvidenceValueScope } from "../../../src/models/trust/evidence-classification.js";
import { WorkflowIdSchema } from "../../../src/rules/identity/ids.js";

const values: readonly { scope: EvidenceValueScope; value: unknown }[] = [
  ...[ReadApprovedOcrRecords, ReadWorkbookReference, ReadI9CheckPeople, ReadI9CheckRequests, ReadI9CheckAccounting, ReadI9CheckRows, ReadI9CheckPublication]
    .map(contract => ({ scope: { kind: "task-output" as const, taskId: contract.id }, value: contract.example })),
  { scope: { kind: "task-output", taskId: ReadI9CheckAccounting.id }, value: { ...ReadI9CheckAccounting.example, state: "partial", verifiedCount: 0, refusedCount: 1,
    people: [{ state: "refused", eid: "10000001", sources: ReadI9CheckAccounting.example.people[0]?.sources, outcome: "failed", runId: "00000000-0000-4000-8000-000000000903" }],
    heldPages: [{ state: "unresolved-identity", source: { ...ReadI9CheckAccounting.example.people[0]?.sources[0], sourcePage: 2, section: "i9-section2" } }] } },
  { scope: { kind: "task-output", taskId: ReadWorkbookReference.id }, value: { state: "read", referenceDigest: "a".repeat(64), reference: ReadI9CheckRequests.example.reference } },
  ...["i9-check-start", "i9-check-start-documents", "i9-check-start-roster-reference", "i9-check-start-retention"].map(id => ({
    scope: { kind: "workflow-input" as const, workflowId: WorkflowIdSchema.parse(id) }, value: I9_CHECK_START_EXAMPLE,
  })),
  ...[["i9-check-start", ReadI9CheckPublication.example], ["i9-check-start-documents", ReadI9CheckPeople.example],
    ["i9-check-start-roster-reference", ReadI9CheckRequests.example], ["i9-check-start-retention", ReadI9CheckPublication.example]]
    .map(([id, value]) => ({ scope: { kind: "workflow-result" as const, workflowId: WorkflowIdSchema.parse(id) }, value })),
  ...["i9-check-start", "i9-check-start-retention"].map(id => ({
    scope: { kind: "workflow-result" as const, workflowId: WorkflowIdSchema.parse(id) },
    value: { ...ReadI9CheckRows.example, workbook: { state: "omitted", step: "publication" } },
  })),
  ...["i9-check-start", "i9-check-start-documents", "i9-check-start-roster-reference", "i9-check-start-retention"].map(id => ({
    scope: { kind: "workflow-result" as const, workflowId: WorkflowIdSchema.parse(id) },
    value: { state: "stopped", reason: "retention-results-unavailable" },
  })),
];
it.each(values.map((entry, index) => ({ ...entry, index })))("classifies I-9 parent evidence case $index for $scope", ({ scope, value }) => {
  for (const leaf of evidenceLeaves(value)) {
    classifyEvidenceLeaf(scope, leaf.path);
    redactEvidenceLeaf(scope, leaf);
  }
  assert.throws(() => classifyEvidenceLeaf(scope, "unexpected"));
});
