import { launchRefusal } from "../../../src/backend/runs/start/launch-modes.js";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { listedWorkflow } from "../../../src/backend/app/composition/dashboard/shell-reads.js";
import { assertWorkflowStart } from "../../../src/backend/runs/start/preflight-scope.js";
import { compensationTasks } from "../../../src/backend/systems/ucpath/compensation-tasks.js";
import { ucpathDriver } from "../../../src/backend/systems/ucpath/driver-declaration.js";
import { compensationProofExample } from "../../../src/models/systems/ucpath/match-compensation.js";
import { CompensationProofSchema } from "../../../src/models/ui/ucpath-compensation.js";
import { UcpathSubmitCompensation } from "../../../src/models/systems/ucpath/submit-compensation.js";
import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { compensationWorkflow } from "../../../src/workflows/comp-update/workflow.js";
import { registration } from "../../../src/workflows/comp-update/index.js";

it("compiles the complete compensation workflow and its three ordered step proofs", () => {
  assert.equal(compileWorkflow(compensationWorkflow).descriptor.id, "comp-update");
  assert.equal(registration.proofs.length, 3);
  assert.ok(compileWorkflow(registration.proofs[0].definition).descriptor.id.startsWith("comp-update-"));
  assert.ok(compileWorkflow(registration.proofs[1].definition).descriptor.id.startsWith("comp-update-"));
  assert.ok(compileWorkflow(registration.proofs[2].definition).descriptor.id.startsWith("comp-update-"));
});

it("extends the single UCPath declaration for every compensation task and forbids repeated raises", () => {
  for (const task of Object.values(compensationTasks)) assert.strictEqual(task.driver, ucpathDriver);
  assert.equal(UcpathSubmitCompensation.writeSafety.idempotency.repeat, "forbidden");
  assert.equal(UcpathSubmitCompensation.writeSafety.idempotency.recoveryAbsence.kind, "unprovable");
});

it("preserves observed compensation proof names without normalization", () => {
  const observed = { ...compensationProofExample, expectedName: "Example, Alex  Jordan" };
  assert.deepEqual(CompensationProofSchema.parse(observed), observed);
  for (const expectedName of ["", " ", " Example, Alex", "Example, Alex "]) {
    assert.equal(CompensationProofSchema.safeParse({ ...observed, expectedName }).success, false);
  }
});

afterEach(() => { vi.unstubAllEnvs(); });

it("refuses live Compensation Update before planning while admitting dry runs", () => {
  const { descriptor } = compileWorkflow(compensationWorkflow);
  vi.stubEnv(RUNTIME_PROFILE_ENV, "development");
  assert.equal(listedWorkflow(descriptor, "development"), true);
  assert.equal(launchRefusal(descriptor, true), undefined);
  assert.equal(launchRefusal(descriptor, false), "Compensation Update requires a dry run");
  assert.equal(listedWorkflow(descriptor, "staging"), false);
  assert.equal(listedWorkflow(descriptor, "production"), false);
  assert.throws(() => assertWorkflowStart(descriptor, false, undefined), /Compensation Update requires a dry run/u);
  assert.doesNotThrow(() => assertWorkflowStart(descriptor, true, undefined));
});

it.each(["staging", "production"])("holds both compensation modes before launch input resolution on %s", profile => {
  vi.stubEnv(RUNTIME_PROFILE_ENV, profile);
  const { descriptor } = compileWorkflow(compensationWorkflow);
  const inputs = () => assert.fail("A profile hold must precede input resolution");
  for (const dryRun of [true, false]) {
    assert.equal(launchRefusal(descriptor, dryRun, { inputs }), "Compensation Update is only available in development");
  }
});
