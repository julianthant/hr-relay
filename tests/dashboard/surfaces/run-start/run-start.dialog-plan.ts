import assert from "node:assert/strict";
import { act } from "react";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { projectStartRows, projectStartSteps, startRowWire } from "../../../../src/backend/runs/start/step-selection.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../../../src/models/dashboard/start-plan.js";
import { RUN_DIALOG_PDF_CATALOG, RUN_DIALOG_RERUN_SOURCE, RUN_DIALOG_WORKFLOW } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const h = createRunStartDialogHarness();
const descriptor = DESCRIPTORS.find(entry => entry.id === "person-lookup");
assert.ok(descriptor?.surfaces.inputRun);
const typed: RunStartWorkflow = { ...h.WORKFLOWS[0], workflowId: descriptor.id, label: descriptor.label, version: descriptor.version,
  steps: projectStartSteps(descriptor), rows: projectStartRows(descriptor).map(startRowWire),
  inputRun: { state: "present", surface: { ...descriptor.surfaces.inputRun, supportsDryRun: true } } };
const servedIn = (catalog: typeof RUN_DIALOG_PDF_CATALOG): RunStartWorkflow => {
  const found = catalog.find(entry => entry.id === RUN_DIALOG_WORKFLOW)?.served; assert.ok(found); return found;
};
const snapshot = RerunValuesSnapshotSchema.parse({
  sourceInput: { state: "available", value: { mode: "search", emplId: "10873698", crmCheck: true, keepNonHdh: false, includeCrmDates: true } },
  source: { runId: RUN_DIALOG_RERUN_SOURCE.runId, version: RUN_DIALOG_RERUN_SOURCE.expectedVersion, workflow: typed.workflowId,
    descriptorVersion: typed.version, contractFingerprint: h.HASH, outcome: "failed", dryRun: false, priority: "interactive", browserMode: "headless" },
  steps: typed.steps.map(step => ({ key: step.key, state: "completed", nodes: [{ nodeId: step.key, state: "completed", reason: "checkpoint" }] })),
  values: [], transactions: [],
});
export function assertCheckingStart() {
  const matches = h.buttons().filter(button => h.buttonName(button) === "Start run");
  assert.equal(matches.length, 1);
  const [start] = matches;
  assert.ok(start);
  assert.equal(document.activeElement === start, true);
  assert.equal(start.getAttribute("aria-busy"), "true");
  assert.equal(start.getAttribute("aria-disabled"), "true");
}

async function settleAll() { for (let wait = 0; wait < 6; wait += 1) await h.settle(); }
async function settleLong() { for (let wait = 0; wait < 6; wait += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); }
function planFor(request: unknown) {
  const asked = StartPlanRequestSchema.parse(request);
  const plan = h.planResponse("5a000000-0000-4000-8000-000000000001");
  const references = (asked.workbookReferences ?? []).map(chosen => ({ libraryId: chosen.libraryId, version: chosen.expectedVersion,
    worksheets: [{ sheetId: chosen.sheetId, name: "First" }], type: { id: "roster-type", name: "Roster", keyFieldId: "eid", fields: ["eid"], defaultWorkbookId: "roster" } }));
  return StartPlanWireSchema.parse({ ...plan, workflowId: asked.workflowId, dryRun: asked.dryRun, ...(asked.priority === undefined ? {} : { priority: asked.priority }),
    planned: plan.planned.map(entry => references.length === 0 ? entry : { ...entry, workbookReferences: references }),
    ...(asked.rerunSource === undefined ? {} : { rerun: { source: asked.rerunSource, warnings: [], warningDigest: h.HASH,
      ...(asked.warningAcknowledgment === undefined ? {} : { acknowledgment: asked.warningAcknowledgment }) } }) });
}

export { h, descriptor, typed, servedIn, snapshot, settleAll, settleLong, planFor };
