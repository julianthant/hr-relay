import type { AnyCommitTaskContract } from "../../../../src/models/task/task-contract.js";
import type { WorkflowTimelineTuple } from "../../../../src/workflow-kit/workflow-entries.js";
import { registryForTaskStores } from "../../../../src/backend/app/registries/task-store-loaders.js";
import { TASK_STORES } from "../../../../src/backend/app/registries/task-registry.js";
import type { RegisteredTaskStore } from "../../../../src/workflow-kit/task-registry.js";

export function executorSteps(steps: readonly WorkflowTimelineTuple[], commits: Readonly<Record<string, AnyCommitTaskContract>>): WorkflowTimelineTuple[] {
  return steps.map(([group, entries]) => [group, entries.map(entry => {
    if (entry.kind !== "transaction") return entry;
    const commitContract = commits[entry.id];
    if (!commitContract) throw new Error(`Missing executor contract for ${entry.id}`);
    return { ...entry, commitContract, contracts: entry.contracts.map(contract => contract.effect === "commit" ? commitContract : contract) };
  })]);
}

export function executorStores(replacement: RegisteredTaskStore) {
  return registryForTaskStores(TASK_STORES.map(store => store.namespace === replacement.namespace ? replacement : store));
}
