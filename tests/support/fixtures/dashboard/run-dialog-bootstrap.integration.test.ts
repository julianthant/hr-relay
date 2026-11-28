import assert from "node:assert/strict";
import { it } from "vitest";
import snapshot from "./run-dialog-bootstrap.json" with { type: "json" };
import workStudy from "./run-dialog-work-study.json" with { type: "json" };
import separations from "./run-dialog-separations.json" with { type: "json" };
import onboarding from "./run-dialog-onboarding.json" with { type: "json" };
import { FIXTURE_BOOTSTRAP } from "./fixture-bootstrap.js";
import { DESCRIPTORS, descriptorSetHash, INTAKE_PROJECTIONS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { buildBootstrap } from "../../../../src/backend/runs/queries/bootstrap.js";
import { projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { healthyDashboardPreflightReport } from "../preflight-seams.js";

it("the Run dialog's saved bootstrap is the served fixture bootstrap", () => {
  assert.deepEqual(snapshot, JSON.parse(JSON.stringify(FIXTURE_BOOTSTRAP)));
});

async function served(workflowId: string): Promise<unknown> {
  const descriptor = DESCRIPTORS.find(candidate => String(candidate.id) === workflowId);
  assert.ok(descriptor);
  const clock = manualClock(new Date("2026-08-26T21:00:00.000Z"));
  const intake = INTAKE_PROJECTIONS[workflowId];
  const wire = await buildBootstrap({ appVersion: "0.1.0", actorLabel: () => "Fixture Operator", clock,
    modules: [{ descriptor, role: defineWorkflowRole({ kind: "composition" }), ...(intake === undefined ? {} : { intake }) }],
    descriptorSetHash: descriptorSetHash([descriptor.contractFingerprint]), settingsSchemaHash: descriptorSetHash(["settings-schema"]),
    projection: { generation: () => 1 }, authorityMeta: () => ({ schemaVersion: 1, authorityGeneration: 1 }),
    workbookCompatibility: () => projectWorkbookCompatibility([{ id: descriptor.id, label: descriptor.label,
      requiredWorkbookFields: descriptor.requiredWorkbookFields, workbookReference: descriptor.workbookReference }], []),
    preflightReport: () => healthyDashboardPreflightReport(clock) });
  return JSON.parse(JSON.stringify(wire.workflows[0]));
}

it("the Work-Study entry saved for the cancelled-rerun stories is the served one", async () => {
  assert.deepEqual(workStudy, await served("work-study"));
});

it("the Separations entry saved for the Steps stories is the served one", async () => {
  assert.deepEqual(separations, await served("separations"));
});

it("the Onboarding steps and rows saved for the worksheet stories are the served ones", async () => {
  assert.deepEqual(onboarding, await served("onboarding"));
});

it("the intake sessions saved for the Run dialog stories are the served fixture sessions", async () => {
  const { FIXTURE_INTAKE_IDS, FIXTURE_INTAKE_SESSIONS } = await import("./fixture-intake.js");
  const saved = await import("./run-dialog-intake-sessions.json", { with: { type: "json" } });
  assert.deepEqual(saved.default, JSON.parse(JSON.stringify({ ids: FIXTURE_INTAKE_IDS, sessions: FIXTURE_INTAKE_SESSIONS })));
});
