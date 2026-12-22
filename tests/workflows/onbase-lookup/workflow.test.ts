import assert from "node:assert/strict";
import { it } from "vitest";
import { stepProofModuleOf } from "../../../src/backend/app/registries/step-proof-modules.js";
import { INTAKE_PROJECTIONS, workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { assistantWorkflowFacts, assistantWorkflowRunMode } from "../../../src/backend/assistant/plugins/workflows/facts.js";
import { OnbaseLookupInput, OnbaseLookupResult } from "../../../src/models/systems/onbase/read-documents.js";
import { parseInputRunText, toRawSubmission } from "../../../src/models/workflow/ingress.js";
import { workflowProjections } from "../../../src/workflow-kit/workflow.js";

it("exposes a read-only employee lookup and mapped roster intake", () => {
  const { descriptor } = workflowModuleOf("onbase-lookup");
  assert.equal(assistantWorkflowRunMode(descriptor), "live-read");
  assert.ok(workflowProjections(descriptor).contracts.every(contract => contract.effect === "read"));
  assert.equal(INTAKE_PROJECTIONS[descriptor.id]?.targets[0]?.canonicalFieldId, "eid");
  const parser = descriptor.surfaces.inputRun?.parser;
  assert.ok(parser);
  assert.deepEqual(parseInputRunText(parser, "10000001;10000002").map(toRawSubmission), [{ emplId: "10000001" }, { emplId: "10000002" }]);
  assert.equal(assistantWorkflowFacts([descriptor]).facts[0]?.start, "live-read");
});

it("distinguishes document presence from exact-page comparison in the workflow description and outcomes", () => {
  const { descriptor } = workflowModuleOf("onbase-lookup");
  assert.ok(descriptor.outcomeProjection);
  const { cases } = descriptor.outcomeProjection;
  assert.equal(cases.find(item => item.value === "exact-page-absent")?.label, "No exact page match");
  assert.equal(cases.find(item => item.value === "absent")?.label, "No Emergency Contact document of this type");
  assert.equal(cases.find(item => item.value === "exact-page-present")?.label, "Exact page found");
  assert.ok(descriptor.summary);
  assert.match(descriptor.summary, /document type/u);
  assert.match(descriptor.summary, /Document Name/u);
  const lookup = descriptor.timeline.find(step => step.key === "lookup");
  assert.ok(lookup?.description);
  assert.match(lookup.description, /document type/u);
  assert.match(lookup.description, /Document Name/u);
});

it("rejects provider diagnosis text and extra result fields at the lookup boundary", () => {
  assert.equal(OnbaseLookupInput.safeParse({ emplId: "10800000", pageSha256: "invalid" }).success, false);
  assert.equal(OnbaseLookupInput.safeParse({ emplId: "10800000", employee: "extra" }).success, false);
  assert.equal(OnbaseLookupResult.safeParse({ state: "unknown", reason: "provider employee detail" }).success, false);
  assert.equal(OnbaseLookupResult.safeParse({ state: "present", matches: 1, employee: "10000001" }).success, false);
  assert.equal(OnbaseLookupResult.safeParse({ state: "absent", matches: 0 }).success, false);
});

it("registers a read-only step proof with the same task and result contract", () => {
  const parent = workflowModuleOf("onbase-lookup");
  const proof = stepProofModuleOf("onbase-lookup-lookup");
  assert.ok(proof);
  assert.deepEqual(proof.role, { kind: "chunk-harness", of: "onbase-lookup", step: "lookup" });
  const parentContracts = workflowProjections(parent.descriptor).contracts;
  assert.deepEqual(parentContracts.map(contract => contract.id), ["workbooks/read-reference-fields", "onbase/read-documents"]);
  assert.deepEqual(workflowProjections(proof.descriptor).contracts, parentContracts.filter(contract => contract.id === "onbase/read-documents"));
  assert.equal(proof.definition.result.schema, parent.definition.result.schema);
  assert.throws(() => workflowModuleOf("onbase-lookup-lookup"), /not registered/u);
});
