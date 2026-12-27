import assert from "node:assert/strict";
import { it } from "vitest";
import { registeredWorkflowFingerprints } from "../../../scripts/build/backend.js";
import { STEP_PROOF_MODULES } from "../../../src/backend/app/registries/step-proof-modules.js";
import { CHILD_ONLY_WORKFLOW_MODULES, WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { compileWorkflow, type AnyWorkflowDefinition } from "../../../src/workflow-kit/workflow-definition.js";
import { WORKFLOW_REGISTRATIONS } from "../../../src/backend/app/registries/workflow-registrations.js";
import { everyEntryKindWorkflow } from "../../support/fixtures/workflow-definition-fixtures.js";

it("builds one fingerprint for every registered workflow and step proof, equal to the live source fingerprint", async () => {
  const table = await registeredWorkflowFingerprints();
  const live = [...WORKFLOW_MODULES, ...CHILD_ONLY_WORKFLOW_MODULES, ...STEP_PROOF_MODULES].map(module => [String(module.descriptor.id), module.descriptor.contractFingerprint] as const);
  assert.ok(STEP_PROOF_MODULES.length > 0);
  assert.deepEqual(Object.keys(table).sort(), WORKFLOW_REGISTRATIONS.flatMap(({ definition, proofs }) => [definition, ...proofs.map(proof => proof.definition)]).map(definition => String(definition.id)).sort());
  assert.deepEqual(Object.fromEntries(live), { ...table });
});

function withVersion<Definition extends AnyWorkflowDefinition>(definition: Definition, version: number): Definition {
  return { ...definition, version };
}

it("moves a workflow's built fingerprint when a fingerprint input changes and refuses a duplicate id", async () => {
  const before = await registeredWorkflowFingerprints([{ definition: everyEntryKindWorkflow }]);
  const changed = await registeredWorkflowFingerprints([{ definition: withVersion(everyEntryKindWorkflow, everyEntryKindWorkflow.version + 1) }]);
  const id = String(everyEntryKindWorkflow.id);
  assert.notEqual(changed[id], before[id]);
  assert.equal(before[id], compileWorkflow(everyEntryKindWorkflow).descriptor.contractFingerprint);
  await assert.rejects(registeredWorkflowFingerprints([{ definition: everyEntryKindWorkflow }, { definition: everyEntryKindWorkflow }]),
    /relay-workflow-fingerprint-duplicate: fixture-every-entry-kind/u);
});

it("compiles a supplied identity without hashing and computes it when none is supplied", () => {
  const supplied = FingerprintSchema.parse("a".repeat(64));
  assert.equal(compileWorkflow({ ...everyEntryKindWorkflow }, { contractFingerprint: supplied }).descriptor.contractFingerprint, supplied);
  assert.equal(compileWorkflow({ ...everyEntryKindWorkflow }).descriptor.contractFingerprint, compileWorkflow(everyEntryKindWorkflow).descriptor.contractFingerprint);
});
