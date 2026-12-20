import { compensationTasks } from "../../../src/backend/systems/ucpath/compensation-tasks.js";
import { ucpathDriver } from "../../../src/backend/systems/ucpath/driver-declaration.js";
import { UcpathSubmitCompensation } from "../../../src/models/systems/ucpath/submit-compensation.js";
import assert from "node:assert/strict";
import { it } from "vitest";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { compensationWorkflow } from "../../../src/workflows/comp-update/workflow.js";
import { registration } from "../../../src/workflows/comp-update/index.js";

it("compiles the complete compensation workflow and its three ordered step proofs", () => {
  assert.equal(compileWorkflow(compensationWorkflow).descriptor.id, "comp-update");
  assert.equal(registration.proofs.length, 3);
  for (const proof of registration.proofs) { assert.ok(compileWorkflow(proof.definition).descriptor.id.startsWith("comp-update-")); }
});

it("extends the single UCPath declaration for every compensation task and forbids repeated raises", () => {
  for (const task of Object.values(compensationTasks)) assert.strictEqual(task.driver, ucpathDriver);
  assert.equal(UcpathSubmitCompensation.writeSafety.idempotency.repeat, "forbidden");
});
