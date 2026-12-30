import { listedWorkflow } from "./shell-reads.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { Fingerprint } from "../../../../rules/identity/ids.js";
import { runtimeProfile } from "../../config/runtime-isolation.js";
import { listedWorkflowModules, READABLE_WORKFLOW_MODULES, readPendingImplBindings } from "../../registries/workflow-registry.js";
import { buildUiTaskLinks } from "../../../systems/ui-task-links.js";
import { EXPLORER_SOURCE_ROOT, readScenarioSources, registerExplorerCatalog, type ExplorerCatalog, type ExplorerModuleView,
  type ExplorerQueryDeps } from "../../../runs/queries/explorer.js";
import type { ExplorerRouteDeps } from "../../../transports/http/routes/explorer-types.js";
import { yieldToTimersAndRequests } from "./startup-turn.js";

const listedModules = listedWorkflowModules(READABLE_WORKFLOW_MODULES, runtimeProfile);
const registered = new Map<Fingerprint, ExplorerRouteDeps>();

function catalogOnFirstRead(build: () => Promise<ExplorerCatalog>): ExplorerQueryDeps {
  let built: ExplorerCatalog | undefined;
  let building: Promise<ExplorerCatalog> | undefined;
  return Object.freeze({ read: async () => {
    if (built !== undefined) return built;
    const current = building ??= build();
    try {
      built = await current;
      return built;
    } finally {
      if (building === current) building = undefined;
    }
  } });
}

export function composeExplorer(input: { clock: Clock; descriptorSetHash: Fingerprint },
  modules: readonly ExplorerModuleView[] = listedModules): ExplorerRouteDeps {
  const processCatalog = modules === listedModules;
  const retained = processCatalog ? registered.get(input.descriptorSetHash) : undefined;
  if (retained !== undefined) return retained;
  const deps = Object.freeze({ explorer: catalogOnFirstRead(() => registerExplorerCatalog({ ...input,
    modules: modules.filter(({ descriptor }) => listedWorkflow(descriptor)),
    pendingImplBindings: readPendingImplBindings(EXPLORER_SOURCE_ROOT), uiTaskLinks: buildUiTaskLinks(),
    listScenarioSources: () => readScenarioSources(EXPLORER_SOURCE_ROOT) }, yieldToTimersAndRequests)) });
  if (processCatalog) registered.set(input.descriptorSetHash, deps);
  return deps;
}
