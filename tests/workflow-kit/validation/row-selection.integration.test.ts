import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it, vi } from "vitest";
import { z } from "zod";
import { buildRunWorkbookSection } from "../../../src/backend/runs/workbooks.js";
import { createWorkbookLibraryService } from "../../../src/backend/workbooks/workbook-library-service.js";
import { WORKSHEET_ROW_CHOICE_GATE, WorksheetRowChoiceSchema } from "../../../src/models/processing/workbooks/reference-choice.js";
import { CRM_DOCUMENT_ROW_CHOICE_GATE_ID } from "../../../src/models/workflows/crm-doc-download/read-document-rows.js";
import { defineCanonicalInput } from "../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { OcrCanonicalInputSchema } from "../../../src/models/workflows/ocr/input.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../../src/models/workflows/ocr/roster.js";
import { defineWorkflowRole } from "../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, defineWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { createWorkflowDescriptorRegistry } from "../../../src/workflows/registry.js";
import { RowReviewInputSchema, RowReviewResultSchema, rowReviewDescriptor } from "../../support/fixtures/backend/workbook-row-review.js";
import { canonicalChildExecution } from "../../support/helpers/backend/canonical-child-execution.js";
import { assertMismatchedRunRefusesRowChoices } from "../../support/helpers/backend/mismatched-row-choice.js";
import { createRunExecutorTestWorld } from "../../support/helpers/backend/run-executor-world.js";
import { unexpectedWorkbookSync } from "../../support/helpers/backend/workbook-sync.js";

vi.mock("../../../src/models/trust/gate-decision-entries.js", async importOriginal => {
  const { gateDecisionEntries } = await importOriginal<typeof import("../../../src/models/trust/gate-decision-entries.js")>();
  const registered = (source: string, workflowId: string) => {
    const entry = gateDecisionEntries.find(candidate => candidate.workflowId === source && "rowSelection" in candidate);
    assert.ok(entry);
    return { ...entry, workflowId };
  };
  return { gateDecisionEntries: [...gateDecisionEntries, registered("ocr", "synthetic-row-review"),
    registered("i9-check-start", "synthetic-retention-review"), registered("crm-doc-download", "synthetic-document-review")] };
});

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);
const { roster, rosterChoice } = OcrCanonicalInputSchema.shape;
const label = z.string().min(1);

function unusable(id: string, input: z.ZodType<Record<string, unknown>, Record<string, unknown>>, sample: Record<string, unknown>,
  options: Readonly<{ gateId?: string; withoutReference?: boolean; fields?: readonly string[]; keyFieldId?: string }> = {}) {
  return compileWorkflow(defineWorkflow({
    id, version: 1, code: "sur", label: "Unusable row review", icon: "FileScan", category: "documents", input,
    canonicalInput: defineCanonicalInput(input, input, [sample]), inputSubject: "none", surface: { shape: "single" },
    ...(options.withoutReference === true ? {} : { requiredWorkbookFields: [...options.fields ?? OCR_ROSTER_FIELDS],
      workbookReference: { id: OCR_ROSTER_TYPE_ID, keyFieldId: options.keyFieldId ?? "eid", mode: "all" as const, writableFields: [] } }),
    enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [], scenarios: [`${id}/refused`],
    identity: { matchKey: () => id }, presentation: { title: () => id }, role: defineWorkflowRole({ kind: "standalone" }),
    steps: ({ gate, result }) => {
      const choice = gate({ id: options.gateId ?? WORKSHEET_ROW_CHOICE_GATE, label: "Choose rows", result: WorksheetRowChoiceSchema }, []);
      return { steps: [[{ key: "rows", label: "Rows" }, [choice]]],
        result: result(z.strictObject({ settled: z.literal(true) }), [choice], () => ({ settled: true as const })) };
    },
  })).descriptor;
}

const rosterSample = { label: "Batch", roster: null, rosterChoice: "not-required" };
const rosterInput = z.strictObject({ label, roster, rosterChoice });

describe("row selection registration", () => {
  it.each([
    { name: "a missing roster", refused: () => unusable("synthetic-row-review", z.strictObject({ label, rosterChoice }), { label: "Batch", rosterChoice: "not-required" }),
      message: /synthetic-row-review cannot use the "roster" row selection: its input is missing the "roster" field/u },
    { name: "a missing roster choice", refused: () => unusable("synthetic-row-review", z.strictObject({ label, roster }), { label: "Batch", roster: null }),
      message: /missing the "rosterChoice" field/u },
    { name: "a redefined roster choice", refused: () => unusable("synthetic-row-review",
      z.strictObject({ label, roster, rosterChoice: z.enum(["not-required", "required"]) }), rosterSample), message: /"rosterChoice" must reuse the schema/u },
    { name: "a missing I-9 cutoff date", refused: () => unusable("synthetic-retention-review", z.strictObject({ label }), { label: "Batch" }),
      message: /"i9-retention" row selection: its input is missing the "asOf" field/u },
    { name: "missing CRM people", refused: () => unusable("synthetic-document-review", z.strictObject({ label }), { label: "Batch" }, { gateId: CRM_DOCUMENT_ROW_CHOICE_GATE_ID }),
      message: /"crm-documents" row selection: its input is missing the "people" field/u },
    { name: "a missing workbook reference", refused: () => unusable("synthetic-row-review", rosterInput, rosterSample, { withoutReference: true }),
      message: /must declare the "ocr-roster" workbook reference in "all" mode/u },
    { name: "a missing worksheet name field", refused: () => unusable("synthetic-row-review", rosterInput, rosterSample, { fields: ["eid"] }),
      message: /workbook fields are missing "fullName"/u },
    { name: "an extra worksheet field", refused: () => unusable("synthetic-row-review", rosterInput, rosterSample, { fields: [...OCR_ROSTER_FIELDS, "email"] }),
      message: /workbook fields include "email"/u },
    { name: "reordered worksheet fields", refused: () => unusable("synthetic-row-review", rosterInput, rosterSample, { fields: ["fullName", "eid"] }),
      message: /must be in the order eid, fullName/u },
    { name: "a different key field", refused: () => unusable("synthetic-row-review", rosterInput, rosterSample, { keyFieldId: "fullName" }),
      message: /key field must be "eid", not "fullName"/u },
    { name: "a captured roster without a workbook reference or row gate",
      refused: () => unusable("synthetic-row-review", rosterInput, rosterSample, { gateId: "other-choice", withoutReference: true }),
      message: /captures an employee roster: it must declare the "ocr-roster" workbook reference in "all" mode/u },
    { name: "a captured roster without a row gate", refused: () => unusable("synthetic-row-review", rosterInput, rosterSample, { gateId: "other-choice" }),
      message: /captures an employee roster but has no "worksheet-row-choice" gate/u },
    { name: "an unconditional gate", refused: () => unusable("synthetic-row-review", rosterInput, rosterSample), message: /must wait only when "rosterChoice" needs a choice/u },
    { name: "an unregistered row gate", refused: () => unusable("synthetic-unregistered-review", rosterInput, rosterSample), message: /registers no row selection/u },
  ])("refuses $name", ({ refused, message }) => {
    const descriptor = refused();
    assert.throws(() => createWorkflowDescriptorRegistry([descriptor], []), message);
  });
});

async function startRowReview(...archiveNames: readonly string[]) {
  const descriptor = rowReviewDescriptor;
  const harness = await world.executorHarness({ descriptor });
  const { database, path, clock } = harness.authority;
  const library = createWorkbookLibraryService({ repository: database.authority.workbooks, clock, sync: unexpectedWorkbookSync });
  const sheet = (id: string, name: string, names: readonly string[]) => ({ id, name, width: 2, hidden: [], headerRow: 1,
    columnBindings: OCR_ROSTER_FIELDS.map((fieldId, index) => ({ id: fieldId, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
    rows: [{ id: "header", cells: OCR_ROSTER_FIELDS.map(value => ({ value })) }, ...names.map((fullName, index) => ({ id: index === 0 ? "person" : "second-person", cells: [{ value: `1000000${String(index + 1)}` }, { value: fullName }] }))] });
  const saved = library.create({ name: "Roster", themes: [], hasFormulas: false, sheets: [sheet("people", "People", ["Example, Alex", "Example, Blair"].slice(0, archiveNames.length)),
    sheet("archive", "Archive", archiveNames)] });
  database.authority.workbooks.putType({ id: OCR_ROSTER_TYPE_ID, name: "Roster", keyFieldId: "eid", fields: [...OCR_ROSTER_FIELDS], defaultWorkbookId: null });
  library.operatorOperation(saved.libraryId, "roster-type", { kind: "metadata", expectedVersion: 1, metadata: { typeId: OCR_ROSTER_TYPE_ID, sharePoint: null } });
  const expectedVersion = library.read(saved.libraryId).version;
  const execution = canonicalChildExecution(harness.deps, database, path, { resolve: id => id === descriptor.id ? descriptor : undefined, options: { workbooks: library } });
  const started = execution.start(descriptor, { batchLabel: "Fictional batch", roster: null }, { dryRun: false,
    workbookReferences: ["people", "archive"].map(sheetId => ({ entry: 1, libraryId: saved.libraryId, sheetId, expectedVersion })) });
  const { run } = await execution.execute(started, world.SIGNAL);
  assert.ok(run);
  return { database, authority: database.authority, clock, execution, run };
}

it("skips the picker and records no choice when the captured roster agrees", async () => {
  const { authority, run } = await startRowReview("Example, Alex");
  const { runId } = run.envelope;
  const input = RowReviewInputSchema.parse(run.input.parsed.value);
  assert.equal(input.rosterChoice, "not-required");
  assert.deepEqual(input.roster?.rows.map(row => [row.eid, row.name]), [["10000001", "Example, Alex"]]);
  assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", JSON.stringify(run.lifecycle));
  assert.deepEqual(authority.gateResults.listByRun(runId), []);
  assert.deepEqual(RowReviewResultSchema.parse(authority.runResults.get(runId)?.result.value), { batchLabel: "Fictional batch", choice: null });
});

it("parks a conflicting roster from Start and finishes with the row the operator chose", async () => {
  const { authority, clock, execution, run } = await startRowReview("Example, Alexander");
  const { runId } = run.envelope;
  assert.ok(run.lifecycle.state === "parked-gate", JSON.stringify(run.lifecycle));
  const choice = buildRunWorkbookSection(authority, run).referenceChoices?.[0]?.resolution;
  assert.ok(choice?.state === "available");
  const selected = choice.candidates.find(candidate => candidate.sheetId === "archive");
  assert.ok(selected);
  const settled = execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "resolve-workbook-reference-row", source: "run-detail",
    requestedBy: "local-operator", requestedAt: clock.now().toISOString(), target: choice.target, payload: { sheetId: selected.sheetId, rowId: selected.rowId,
      referenceDigest: selected.referenceDigest, workbookVersion: selected.workbookVersion } });
  assert.equal(settled.state, "applied", JSON.stringify(settled));
  const finished = await execution.execute(run, world.SIGNAL);
  assert.ok(finished.run?.lifecycle.state === "terminal" && finished.run.lifecycle.outcome === "done", JSON.stringify(finished.run?.lifecycle));
  const result = RowReviewResultSchema.parse(authority.runResults.get(runId)?.result.value);
  assert.deepEqual(result.choice?.rows.map(({ key, sheetId, rowId }) => ({ key, sheetId, rowId })), [{ key: choice.target.key, sheetId: "archive", rowId: "person" }]);
});

it("offers and records no row when a synthetic run no longer matches its registered workflow", async () => {
  const { database, clock, execution, run } = await startRowReview("Example, Alexander", "Example, Blaire");
  assertMismatchedRunRefusesRowChoices({ database, kernel: execution.kernel, clock }, rowReviewDescriptor, run);
});
