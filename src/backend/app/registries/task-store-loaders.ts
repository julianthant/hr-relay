import type { SystemId } from "../../../rules/identity/ids.js";
import { defineTaskStoreRegistry, type RegisteredTaskStore } from "../../../workflow-kit/task-registry.js";
import { EXECUTABLE_SCENARIO_IDS } from "../../../workflow-kit/validation/scenario-execution.js";
import { WORKFLOW_REGISTRATIONS } from "../../../workflows/registry.js";

const systemStoreLoaders = {
  ucpath: async () => (await import("../../systems/ucpath/task-registry.js")).ucpathStore,
  crm: async () => (await import("../../systems/crm/task-registry.js")).crmStore,
  onbase: async () => (await import("../../systems/onbase/task-registry.js")).onbaseStore,
  kuali: async () => (await import("../../systems/kuali/task-registry.js")).kualiStore,
  servicenow: async () => (await import("../../systems/servicenow/task-registry.js")).servicenowStore,
  i9: async () => (await import("../../systems/i9/task-registry.js")).i9Store,
  "new-kronos": async () => (await import("../../systems/new-kronos/task-registry.js")).newKronosStore,
  "old-kronos": async () => (await import("../../systems/old-kronos/task-registry.js")).oldKronosStore,
  sharepoint: async () => (await import("../../systems/sharepoint/task-registry.js")).sharepointStore,
  extraction: async () => (await import("../../processing/extraction/task-registry.js")).extractionStore,
  normalization: async () => (await import("../../processing/normalization/task-registry.js")).normalizationStore,
  ocr: async () => (await import("../../processing/ocr/task-registry.js")).ocrStore,
  roster: async () => (await import("../../processing/roster/task-registry.js")).rosterStore,
  workbooks: async () => (await import("../../processing/workbooks/task-registry.js")).workbooksStore,
} satisfies Readonly<Record<SystemId, () => Promise<RegisteredTaskStore>>>;

const storeLoaders = new Map<string, () => Promise<RegisteredTaskStore>>([
  ...Object.entries(systemStoreLoaders),
  ...WORKFLOW_REGISTRATIONS.map(({ definition, loadStore }) => [`workflow:${definition.id}`, loadStore] as const),
]);

export function registryForTaskStores(stores: readonly RegisteredTaskStore[]) {
  return defineTaskStoreRegistry(stores, {
    scenarioIds: EXECUTABLE_SCENARIO_IDS,
    tasks: stores.flatMap(store => Object.values(store.tasks).map(({ contract }) => ({ id: contract.id, effect: contract.effect }))),
  });
}

export async function loadRegisteredTaskStores(namespaces: readonly string[] = [...storeLoaders.keys()]) {
  return await Promise.all(namespaces.map(async namespace => {
    const load = storeLoaders.get(namespace);
    if (load === undefined) throw new Error(`unregistered task store ${namespace}`);
    const store = await load();
    if (store.namespace !== namespace) throw new Error(`task store ${namespace} loaded ${store.namespace}`);
    return store;
  }));
}
