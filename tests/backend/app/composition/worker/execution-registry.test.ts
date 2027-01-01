import assert from "node:assert/strict";
import { it } from "vitest";
import { createWorkerExecution } from "../../../../../src/backend/app/composition/worker/execution-registry.js";
import { childWorkflowModuleOf, WORKFLOW_MODULES } from "../../../../../src/backend/app/registries/workflow-registry.js";
import type { WorkflowModule } from "../../../../../src/workflow-kit/workflow-definition.js";
import { launchModes } from "../../../../../src/backend/runs/start/launch-modes.js";
import { compileWorkflow, composeWorkflowModule } from "../../../../../src/workflow-kit/workflow-definition.js";
import { plan1Child, plan1Leaf, plan1Parent, plan1Stores, plan1Workflows } from "../../../../support/fixtures/plan1-operation-workflows.js";
import { descriptorRuntimeNodes, workflowDelegatedDescriptor } from "../../../../../src/workflow-kit/workflow.js";

it.each(WORKFLOW_MODULES.map(module => [String(module.descriptor.id), module] as const))(
  "prepares the registered stores for %s and its admitted descendants",
  async (workflowId, root) => {
    const worker = createWorkerExecution(workflowId);
    assert.deepEqual(worker.initialStores.stores, []);
    assert.throws(() => worker.storesForExecution(workflowId), /worker-execution-task-stores-unprepared/u);
    const checked = new Set<string>();
    const check = async (module: WorkflowModule): Promise<void> => {
      const id = module.descriptor.id;
      if (checked.has(id)) return;
      checked.add(id);
      assert.equal(worker.resolveDescriptor(id), module.descriptor);
      const stores = await worker.prepareStores(id);
      assert.deepEqual(stores.stores, module.stores);
      assert.equal(worker.storesForExecution(id), stores);
      assert.equal(await worker.prepareStores(id), stores);
      for (const node of descriptorRuntimeNodes(module.descriptor)) {
        if (node.kind === "child-run") await check(childWorkflowModuleOf(id, node.target.id));
      }
    };
    await check(root);
  },
);

it("binds exact compiled child definitions for worker launch coverage", () => {
  const modules = plan1Workflows.map(({ definition }) => composeWorkflowModule(compileWorkflow({ ...definition }), plan1Stores.stores));
  const worker = createWorkerExecution(plan1Parent.descriptor.id, {
    resolve: id => modules.find(module => module.descriptor.id === id),
    stores: plan1Stores,
  });
  const child = worker.resolveDescriptor(plan1Child.descriptor.id);
  const leaf = worker.resolveDescriptor(plan1Leaf.descriptor.id);
  assert.ok(child && leaf);
  assert.notEqual(child, plan1Child.descriptor);
  assert.equal(workflowDelegatedDescriptor(worker.descriptor, child.id), child);
  assert.equal(workflowDelegatedDescriptor(child, leaf.id), leaf);
  assert.deepEqual(launchModes(worker.descriptor), { state: "live", supportsDryRun: false });
});
