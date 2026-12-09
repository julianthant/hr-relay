import type { Clock } from "../../../../rules/time/clock.js";
import type { Fingerprint } from "../../../../rules/identity/ids.js";
import { READABLE_WORKFLOW_MODULES, readPendingImplBindings } from "../../registries/workflow-registry.js";
import { buildUiTaskLinks } from "../../../systems/ui-task-links.js";
import { EXPLORER_SOURCE_ROOT, readScenarioSources, registerExplorerCatalog, type ExplorerCatalog, type ExplorerModuleView,
  type ExplorerQueryDeps } from "../../../runs/queries/explorer.js";
import type { ExplorerRouteDeps } from "../../../transports/http/routes/explorer-types.js";
import { yieldToTimersAndRequests } from "./startup-turn.js";

const registered = new Map<Fingerprint, ExplorerRouteDeps>();

function catalogOnFirstRead(build: () => Promise<ExplorerCatalog>): ExplorerQueryDeps {
  let catalog: Promise<ExplorerCatalog> | undefined;
  return Object.freeze({ read: () => {
    if (catalog !== undefined) return catalog;
    const building = build();
    catalog = building;
    building.catch(() => { if (catalog === building) catalog = undefined; });
    return building;
  } });
}

export function composeExplorer(input: { clock: Clock; descriptorSetHash: Fingerprint },
  modules: readonly ExplorerModuleView[] = READABLE_WORKFLOW_MODULES): ExplorerRouteDeps {
  const processCatalog = modules === READABLE_WORKFLOW_MODULES;
  const retained = processCatalog ? registered.get(input.descriptorSetHash) : undefined;
  if (retained !== undefined) return retained;
  const deps = Object.freeze({ explorer: catalogOnFirstRead(() => registerExplorerCatalog({ ...input, modules,
    pendingImplBindings: readPendingImplBindings(EXPLORER_SOURCE_ROOT), uiTaskLinks: buildUiTaskLinks(),
    listScenarioSources: () => readScenarioSources(EXPLORER_SOURCE_ROOT) }, yieldToTimersAndRequests)) });
  if (processCatalog) registered.set(input.descriptorSetHash, deps);
  return deps;
}
