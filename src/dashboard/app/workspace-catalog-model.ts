import { useCallback, useMemo } from "react";
import type { FrontendBootstrapWire } from "../../models/dashboard/bootstrap.js";
import { launchWorkflows } from "../surfaces/run-start/run-launch-model.js";
import { parseWorkflows } from "../surfaces/shell/shell-model.js";
import { servedLaunchWorkflows, useWorkflowCatalogs } from "../surfaces/workflows/workflow-catalog-model.js";
import { servesWorkflowRuns } from "./workflow-sources.js";
import type { ComposeWorkflows } from "./workspace-input.js";

export type WorkspaceCatalog = ReturnType<typeof useWorkspaceCatalog>;

export function useWorkspaceCatalog(boot: FrontendBootstrapWire, composeWorkflows: ComposeWorkflows) {
  const workflows = useMemo(() => parseWorkflows(boot.workflows), [boot.workflows]);
  const launchable = useMemo(() => launchWorkflows(workflows), [workflows]);
  const composition = useMemo(() => composeWorkflows(launchable), [composeWorkflows, launchable]);
  const { workflowCatalog, servedWorkflowCatalog } = useWorkflowCatalogs(launchable, composition.sources, boot.featureAvailability);
  const dataSources = composition.dataSources ?? composition.sources;
  const servesRuns = composition.servedDay ?? Object.values(dataSources).some(servesWorkflowRuns);
  const startWorkflows = useMemo(() => servedLaunchWorkflows(workflowCatalog), [workflowCatalog]);
  const canStartRun = useCallback((id: string) => workflowCatalog.some(entry => entry.id === id && entry.served !== undefined && entry.launch.state === "served"), [workflowCatalog]);
  return { workflows, composition, harness: composition.harness, workflowCatalog, servedWorkflowCatalog, dataSources, servesRuns, startWorkflows, canStartRun };
}
