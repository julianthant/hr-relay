import assert from "node:assert/strict";
import { it } from "vitest";
import { requiresAttemptWorkbookEvidence } from "../../../../src/backend/runtime/execution/run-plan-task.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { ReadWorkbookResult } from "../../../../src/models/processing/workbooks/read-result.js";
import { CrmReadIdocs } from "../../../../src/models/systems/crm/read-idocs.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";

it.each([
  { workflow: "crm-doc-download", selected: ["workbook-reference", "document-rows"] },
  { workflow: "i9-check-start", selected: ["read-reference", "read-reference-conflicts", "read-requests"] },
])("selects only the workbook reference producers and direct derived consumers for $workflow", ({ workflow, selected }) => {
  const descriptor = DESCRIPTORS.find(candidate => candidate.id === workflow);
  assert.ok(descriptor);
  const nodes = descriptorRuntimeNodes(descriptor);
  assert.deepEqual(nodes.filter(node => requiresAttemptWorkbookEvidence(node, nodes)).map(node => node.id), selected);
});

it("does not select publication, browser acquisition, gate or write nodes based on a reference dependency", () => {
  const crm = DESCRIPTORS.find(candidate => candidate.id === "crm-doc-download");
  const owner = DESCRIPTORS.find(candidate => candidate.id === "onboarding");
  assert.ok(crm && owner);
  const nodes = descriptorRuntimeNodes(crm);
  const task = nodes.find(node => node.kind === "task" && node.id === "document-rows");
  const gate = nodes.find(node => node.kind === "gate");
  const transaction = descriptorRuntimeNodes(owner).find(node => node.kind === "transaction");
  assert.ok(task?.kind === "task" && gate?.kind === "gate" && transaction?.kind === "transaction");
  for (const uses of [ReadWorkbookResult, CrmReadIdocs]) {
    assert.equal(requiresAttemptWorkbookEvidence({ ...task, uses }, nodes), false);
  }
  assert.equal(requiresAttemptWorkbookEvidence({ ...task, dryRun: "stop-before-publish" }, nodes), false);
  assert.equal(requiresAttemptWorkbookEvidence({ ...task, dependsOn: [] }, nodes), false);
  assert.equal(requiresAttemptWorkbookEvidence({ ...gate, dependsOn: task.dependsOn }, nodes), false);
  assert.equal(requiresAttemptWorkbookEvidence({ ...transaction, dependsOn: task.dependsOn }, nodes), false);
});
