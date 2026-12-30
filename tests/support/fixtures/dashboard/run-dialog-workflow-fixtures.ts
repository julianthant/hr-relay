import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { descriptorSetHash, workflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { buildBootstrap } from "../../../../src/backend/runs/queries/bootstrap.js";
import { projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { healthyDashboardPreflightReport } from "../preflight-seams.js";

export const REGENERATE_RUN_DIALOG_WORKFLOWS = "node --import tsx tests/support/fixtures/dashboard/run-dialog-workflow-fixtures.ts";

export async function serializeRunDialogWorkflow(workflowId: string): Promise<string> {
  const module = workflowModuleOf(workflowId);
  const { id, label, requiredWorkbookFields, workbookReference } = module.descriptor;
  const clock = manualClock(new Date("2026-08-26T21:00:00.000Z"));
  const wire = await buildBootstrap({ appVersion: "0.1.0", actorLabel: () => "Fixture Operator", clock,
    modules: [module], descriptorSetHash: descriptorSetHash([module.descriptor.contractFingerprint]),
    settingsSchemaHash: descriptorSetHash(["settings-schema"]), projection: { generation: () => 1 },
    authorityMeta: () => ({ schemaVersion: 1, authorityGeneration: 1 }), workbookCompatibility: () => projectWorkbookCompatibility([{ id, label, requiredWorkbookFields, workbookReference }], []),
    preflightReport: () => healthyDashboardPreflightReport(clock) });
  const [workflow] = wire.workflows;
  assert.ok(workflow);
  return JSON.stringify(workflow, null, 2) + "\n";
}

if (import.meta.main) {
  for (const workflowId of ["work-study", "separations", "onboarding", "process-eid"]) {
    writeFileSync(new URL(`./run-dialog-${workflowId}.json`, import.meta.url), await serializeRunDialogWorkflow(workflowId));
  }
}
