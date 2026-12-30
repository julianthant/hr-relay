// @vitest-environment jsdom
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { READABLE_WORKFLOW_MODULES } from "../../../../src/backend/app/registries/workflow-registry.js";
import { createStartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { projectStartRows, projectStartSteps, startRowWire } from "../../../../src/backend/runs/start/step-selection.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../../../src/models/dashboard/start-plan.js";
import { ProcessEidResult } from "../../../../src/models/workflows/process-eid/result.js";
import { CommandResultSchema, StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { processEidLookup, processEidRow } from "../../../support/fixtures/process-eid.js";
import { createReferenceCheckWriteWorld } from "../../../support/helpers/backend/reference-check-write-world.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { healthyUcpathDriver, sessionFactoryHarness } from "../../../support/helpers/phase1f-executor-harness.js";

const h = createRunStartDialogHarness();
const world = createReferenceCheckWriteWorld();
const resolve = (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor;
afterEach(async () => {
  await h.cleanup();
  await world.cleanup();
});

it("starts from the saved worksheet alone and publishes only a confirmed employee ID", async () => {
  const flow = resolve("process-eid");
  assert.ok(flow?.surfaces.inputRun);
  const reads: string[] = [];
  const sessions = sessionFactoryHarness({ ucpath: () => ({ ...healthyUcpathDriver(),
    async readTransactionEmployee({ transactionNumber }: { transactionNumber: string }) {
      reads.push(transactionNumber);
      if (transactionNumber === "T009000002") return { state: "not-found" as const, transactionNumber };
      if (transactionNumber === "T009000003") throw new Error("Duplicate exact transaction rows");
      return { ...processEidLookup, transactionNumber };
    },
  }) });
  const f = await world.fixture(flow, sessions, resolve);
  const sheet = f.spreadsheet("Onboarding", "New hires", ["livedName", "transactionNumber", "eid", "fullName"], [
    ["Jules Example", processEidRow.transactionNumber, "", processEidRow.livedName],
    ["Avery Vale", "T009000002", "", ""], ["Avery Vale", "T009000003", "", ""], ["Avery Vale", "T009000004", "", ""],
    ["Taylor Reed", "invalid", "", ""], ["Rowan Stone", "T009000006", "10000002", ""],
  ]);
  const { authority } = f.database;
  const source = f.library.read(sheet.libraryId);
  const config = authority.runtimeConfig.get();
  assert.ok(config);
  const planner = createStartPlanService({ authority: f.database, authorityRead: f.database, clock: f.clock, ids: { uuid: randomUUID },
    descriptors: { resolve }, planTtlMs: 600_000, workbooks: f.library,
    configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId, plannedBy: "local-operator" });
  const dialog = await h.openDialog(h.stubClient({
    workbookList: async () => [], workbookCatalog: async () => authority.workbooks.catalog(), workbookTypes: async () => authority.workbooks.types(),
    workbookOpen: async (id: string) => f.library.read(id),
    workbookCompatibility: async () => f.library.compatibility([{ id: flow.id, label: flow.label, requiredWorkbookFields: flow.requiredWorkbookFields, workbookReference: flow.workbookReference }]),
    submitStartPlan: async input => {
      const request = StartPlanRequestSchema.parse(input);
      assert.deepEqual(request.submissions, [{ source: "roster" }]);
      return StartPlanWireSchema.parse(planner.plan(request));
    },
    executeCommand: async input => CommandResultSchema.parse(f.kernel.execute(StartCommandRequestSchema.parse(input))),
  }), { workflows: [{ ...h.WORKFLOWS[0], workflowId: flow.id, label: flow.label, version: flow.version,
    requiredWorkbookFields: [...flow.requiredWorkbookFields], workbookReference: flow.workbookReference,
    steps: projectStartSteps(flow), rows: projectStartRows(flow).map(startRowWire), inputRun: { state: "present", surface: flow.surfaces.inputRun } }],
    panelWorkflowId: flow.id });
  await h.settle();
  assert.ok(document.querySelector("textarea") === null);
  assert.equal(dialog.disabled("Next"), true);
  await h.chooseReference("Onboarding");
  await dialog.press("Next");
  await dialog.press("1 Input");
  await dialog.press("Remove Onboarding");
  assert.equal(dialog.disabled("Next"), true);
  await h.chooseReference("Onboarding");
  await dialog.press("Next");
  await dialog.press("Start run");
  const runs = authority.runs.listByWorkflow(flow.id);
  assert.equal(runs.length, 1);
  const run = runs[0];
  let settled = await f.execute(run);
  for (let i = 0; i < 5 && settled.lifecycle.state !== "terminal"; i++) settled = await f.execute(run);
  assert.equal(settled.lifecycle.state, "terminal");
  const result = ProcessEidResult.parse(authority.runResults.get(run.envelope.runId)?.result.value);
  assert.ok(result.workbook?.state === "saved");
  const rows = f.library.read(result.workbook.libraryId).workbook.sheets[0].rows.slice(1);
  assert.deepEqual(rows.map(row => row.cells[8].value), ["found", "not-found", "failed", "failed", "invalid-transaction", "assigned-id"]);
  assert.deepEqual(rows.map(row => row.cells[12].value), ["10000001", "", "", "", "", ""]);
  assert.deepEqual(reads.sort(), [processEidRow.transactionNumber, "T009000002", "T009000003", "T009000004"]);
  assert.deepEqual(f.library.read(sheet.libraryId), source);
  for (const member of [run, ...authority.runs.listChildren(run.envelope.runId)]) {
    assert.deepEqual(authority.writeIntents.listByRun(member.envelope.runId), []);
  }
});
