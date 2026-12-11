
import {
  READABLE_WORKFLOW_MODULES,
  readPendingImplBindings,
} from "../../../src/backend/app/registries/workflow-registry.js";
import type { Clock } from "../../../src/rules/time/clock.js";
import type { Fingerprint } from "../../../src/rules/identity/ids.js";
import {
  EXPLORER_SOURCE_ROOT,
  buildWorkflowExplorer,
  registerExplorerCatalog,
  type ExplorerQueryDeps,
  type ExplorerQueryInput,
} from "../../../src/backend/runs/queries/explorer.js";
import { buildUiTaskLinks } from "../../../src/backend/systems/ui-task-links.js";

const REPO_ROOT = EXPLORER_SOURCE_ROOT;

export function registeredScenarioFixtureSources(): readonly Readonly<{ path: string; text: string }>[] {
  return [];
}

export function explorerQueryDeps(
  clock: Clock,
  descriptorSetHash: Fingerprint,
): ExplorerQueryInput {
  return {
    clock,
    modules: READABLE_WORKFLOW_MODULES,
    descriptorSetHash,
    pendingImplBindings: readPendingImplBindings(REPO_ROOT),
    uiTaskLinks: buildUiTaskLinks(),
    listScenarioSources: registeredScenarioFixtureSources,
  };
}

export function registeredExplorerQueryDeps(clock: Clock, descriptorSetHash: Fingerprint): ExplorerQueryDeps {
  let catalog: ReturnType<ExplorerQueryDeps["read"]> | undefined;
  return { read: () => catalog ??= registerExplorerCatalog(explorerQueryDeps(clock, descriptorSetHash), async () => {}) };
}

export function readFixtureExplorer(input: ExplorerQueryInput) {
  return buildWorkflowExplorer(input);
}
