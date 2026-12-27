import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import type { TaskStoreRegistry } from "../../../../workflow-kit/task-registry.js";
import { compileWorkflow, composeWorkflowModule, type AnyWorkflowDefinition, type WorkflowModule } from "../../../../workflow-kit/workflow-definition.js";
import {
  bindWorkflowDelegationTargets, descriptorRuntimeNodes, workflowProjections, workflowTerminalResultExecution, type AnyWorkflowDescriptor,
} from "../../../../workflow-kit/workflow.js";
import { ASSISTANT_ONLY_WORKFLOWS, createWorkflowDescriptorRegistry, PUBLIC_WORKFLOWS } from "../../../../workflows/registry.js";
import { CHILD_ONLY_WORKFLOWS } from "../../registries/workflow-registrations.js";
import { loadRegisteredTaskStores, registryForTaskStores } from "../../registries/task-store-loaders.js";

const compileRegistration = ({ definition }: Readonly<{ definition: AnyWorkflowDefinition }>) => compileWorkflow(definition);
const standalone = [...PUBLIC_WORKFLOWS, ...ASSISTANT_ONLY_WORKFLOWS].map(compileRegistration);
const children = CHILD_ONLY_WORKFLOWS.map(compileRegistration);
const compiledById = new Map([...standalone, ...children].map(compiled => [String(compiled.descriptor.id), compiled]));
const catalog = createWorkflowDescriptorRegistry(standalone.map(entry => entry.descriptor), children.map(entry => entry.descriptor));

export const workerDescriptors = catalog.descriptors;

export function registeredWorkerDescriptor(id: string): AnyWorkflowDescriptor | undefined {
  return compiledById.get(id)?.descriptor;
}

export interface WorkerExecutionRegistry {
  readonly stores: TaskStoreRegistry;
  resolve(workflowId: string): WorkflowModule | undefined;
  resolveChild?(parentId: string, workflowId: string): WorkflowModule | undefined;
}

function validateSelectedModule(id: string, module: WorkflowModule, previous: WorkflowModule | undefined, stores: TaskStoreRegistry) {
  if (module.descriptor.id !== id || previous !== undefined && previous !== module
    || module.stores.some(store => !stores.stores.includes(store))) throw new Error("worker-execution-registry-mismatch");
  if (compileWorkflow(module.definition).descriptor !== module.descriptor) throw new Error("worker-execution-compiled-descriptor-mismatch");
  const taskIds = module.stores.flatMap(store => Object.values(store.tasks).map(task => task.contract.id));
  for (const node of descriptorRuntimeNodes(module.descriptor)) {
    const required = node.kind === "task" ? [node.uses.id] : node.kind === "transaction"
      ? [node.prepare.uses.id, node.commit.uses.id, node.commit.uses.writeSafety.idempotency.probe.taskId] : [];
    for (const taskId of required) {
      if (taskIds.filter(candidate => candidate === taskId).length !== 1) throw new Error("worker-execution-task-store-mismatch");
    }
  }
}

const emptyStores = registryForTaskStores([]);

export function createWorkerExecution(workflowId: string, selected?: WorkerExecutionRegistry) {
  const selectedModules = new Map<string, WorkflowModule>();
  const parents = new Map<string, Set<string>>();
  const resolve = (id: string, parentId?: string): AnyWorkflowDescriptor | undefined => {
    if (selected === undefined) return parentId === undefined ? catalog.resolve(id) : catalog.resolveChild(parentId, id);
    const module = parentId === undefined || selected.resolveChild === undefined
      ? selected.resolve(id) : selected.resolveChild(parentId, id);
    const previous = selectedModules.get(id);
    if (module === undefined) {
      if (previous !== undefined) throw new Error("worker-execution-registry-changed");
      return undefined;
    }
    validateSelectedModule(id, module, previous, selected.stores);
    selectedModules.set(id, module);
    return module.descriptor;
  };
  const descriptor = resolve(workflowId);
  if (descriptor === undefined) throw new Error(`workflow ${workflowId} is not registered`);
  const systems = new Set(workflowProjections(descriptor).systems);
  const qualify = (producer: AnyWorkflowDescriptor, ancestry: readonly string[]): void => {
    if (ancestry.length >= 16 || ancestry.includes(producer.id)) throw new Error("delegation-definition-cycle-or-depth");
    for (const node of descriptorRuntimeNodes(producer)) {
      if (node.kind !== "child-run") continue;
      const target = resolve(node.target.id, producer.id);
      if (target === undefined || deriveSchemaHash(target.input, "input") !== deriveSchemaHash(node.target.input, "input")
        || workflowTerminalResultExecution(target).schemaHash !== deriveSchemaHash(node.target.result, "output")) throw new Error("delegation-target-descriptor-unavailable");
      for (const system of workflowProjections(target).systems) systems.add(system);
      const admitted = parents.get(node.target.id) ?? new Set<string>();
      admitted.add(producer.id);
      parents.set(node.target.id, admitted);
      qualify(target, [...ancestry, producer.id]);
    }
  };
  qualify(descriptor, []);
  if (selected !== undefined) bindWorkflowDelegationTargets([...selectedModules.values()].map(module => module.descriptor));
  const resolveDescriptor = (id: string) => {
    if (id === workflowId) return resolve(id);
    const admitted = parents.get(id);
    if (admitted === undefined) return undefined;
    let child: AnyWorkflowDescriptor | undefined;
    for (const parentId of admitted) child = resolve(id, parentId);
    return child;
  };
  return Object.freeze({ descriptor, systems, resolveDescriptor, ...executionStores(resolveDescriptor, selected) });
}

function executionStores(resolveDescriptor: (id: string) => AnyWorkflowDescriptor | undefined, selected?: WorkerExecutionRegistry) {
  const preparedStores = new Map<string, TaskStoreRegistry>();
  return Object.freeze({
    initialStores: selected?.stores ?? emptyStores,
    async prepareStores(id: string) {
      const target = resolveDescriptor(id);
      if (target === undefined) throw new Error("worker-execution-descriptor-unavailable");
      if (selected !== undefined) return selected.stores;
      const existing = preparedStores.get(id);
      if (existing !== undefined) return existing;
      const compiled = compiledById.get(id);
      if (compiled === undefined || compiled.descriptor !== target) throw new Error("worker-execution-compiled-descriptor-mismatch");
      const loaded = await loadRegisteredTaskStores(compiled.storeNamespaces);
      const raced = preparedStores.get(id);
      if (raced !== undefined) return raced;
      const stores = registryForTaskStores(composeWorkflowModule(compiled, loaded).stores);
      preparedStores.set(id, stores);
      return stores;
    },
    storesForExecution(id: string) {
      const stores = selected?.stores ?? preparedStores.get(id);
      if (stores === undefined) throw new Error("worker-execution-task-stores-unprepared");
      return stores;
    },
  });
}
