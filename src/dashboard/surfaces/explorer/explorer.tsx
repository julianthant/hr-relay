import { useMemo, useState } from "react";
import { TriangleAlert, Workflow } from "lucide-react";
import { useViewState } from "../../app/navigation/view-route-model.js";
import type { DashboardClient } from "../../client/index.js";
import { EmptyState, FailureNotice } from "../../ds/ui.js";
import { useExplorerWiring } from "../../state/explorer-wiring-adapter.js";
import { dsFocus } from "../../ds/theme/tokens.js";
import { useReportRetryFocus } from "../shared/report-retry-focus-model.js";
import { LoadingRegion } from "../shared/loading/loading.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { explorerMainWorkflowId, explorerPickerEntries } from "./explorer-picker-model.js";
import { ExplorerPage, ExplorerSpecView } from "./explorer-spec-view.js";

function startingChoice(catalog: readonly WorkflowCatalogEntry[], startingWorkflow: string | undefined): string {
  return startingWorkflow ?? catalog.find(entry => entry.source === "served")?.id ?? "";
}

type ExplorerRead = ReturnType<typeof useExplorerWiring>;

function visibleSpec(state: ExplorerRead["state"]) {
  return state.state === "ready" ? state.spec : state.state === "refused" ? state.previous : undefined;
}

function ExplorerDefinition({ id, read, onWorkflow }: { id: string; read: ExplorerRead; onWorkflow: (id: string) => void }) {
  const { state, retry, resource, reading } = read;
  const settled = !reading && (state.state === "ready" || state.state === "unavailable");
  const focus = useReportRetryFocus(id, settled, retry, { owner: resource, reading: reading && !read.deferred });
  const spec = visibleSpec(state);
  const refused = state.state === "refused";
  const showRetry = refused && !focus.joining;
  return <section ref={focus.attachRegion} tabIndex={-1} aria-label="Workflow definition" aria-busy={reading && spec !== undefined || undefined} className={`flex min-w-0 flex-col gap-[var(--ds-space-page-heading-content)] ${dsFocus}`} onBlur={focus.cancel}>
    {showRetry && spec !== undefined && <FailureNotice
      sentence="Could not refresh the workflow definition"
      action={{ label: "Retry", ref: focus.action, onClick: focus.run }} />}
    {spec !== undefined ? <ExplorerSpecView key={id} spec={spec} onWorkflow={onWorkflow} blocked={reading || refused} />
      : state.state === "unavailable" ? <EmptyState className="min-h-[calc(100vh-14rem)]" icon={<TriangleAlert aria-hidden />} title={state.title} />
      : showRetry ? <FailureNotice empty className="min-h-[calc(100vh-14rem)]" sentence="Could not load the workflow definition"
        action={{ label: "Retry", ref: focus.action, onClick: focus.run }} />
      : <LoadingRegion label="Loading workflow definition">{null}</LoadingRegion>}
  </section>;
}

export function WorkflowExplorer({ catalog, client, startingWorkflow }: { catalog: readonly WorkflowCatalogEntry[]; client?: DashboardClient; startingWorkflow?: string }) {
  const [chosen, setWorkflowId] = useViewState("explorerWorkflow", startingChoice(catalog, startingWorkflow));
  const [known, setKnown] = useState<Pick<ExplorerRead, "resource" | "workflows"> & { generation: number }>();
  const workflows = useMemo(() => explorerPickerEntries(catalog), [catalog]);
  const workflowId = explorerMainWorkflowId(chosen, workflows, known?.workflows);
  const version = catalog.find(entry => entry.id === workflowId && entry.source === "served")?.served?.version;
  const read = useExplorerWiring(client, workflowId, version);
  const { resource, workflows: wire } = read;
  const generation = known?.generation ?? 0;
  if (known?.resource !== resource) setKnown({ resource, workflows: wire, generation: generation + 1 });
  else if (wire !== known.workflows) setKnown({ resource, workflows: wire, generation });
  if (workflowId === undefined) return <ExplorerPage workflows={workflows} onWorkflow={setWorkflowId}>
    <EmptyState className="min-h-[calc(100vh-14rem)]" icon={<Workflow aria-hidden />} title="No workflows to show" />
  </ExplorerPage>;
  return <ExplorerPage workflowId={workflowId} workflows={workflows} onWorkflow={setWorkflowId}>
    <ExplorerDefinition id={JSON.stringify([generation, workflowId, version])} read={read} onWorkflow={setWorkflowId} />
  </ExplorerPage>;
}
