import assert from "node:assert/strict";
import { it } from "vitest";
import { createWorkerExecution } from "../../../../../src/backend/app/composition/worker/execution-registry.js";
import { childWorkflowModuleOf, WORKFLOW_MODULES } from "../../../../../src/backend/app/registries/workflow-registry.js";
import type { WorkflowModule } from "../../../../../src/workflow-kit/workflow-definition.js";
import { descriptorRuntimeNodes } from "../../../../../src/workflow-kit/workflow.js";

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
