import { useMemo, useState } from "react";
import { useViewState } from "../../app/navigation/view-route-model.js";
import type { DashboardClient } from "../../client/index.js";
import { Button, EmptyState, FailureNotice } from "../../ds/ui.js";
import { useExplorerWiring } from "../../state/explorer-wiring-adapter.js";
import { formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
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

function ExplorerDefinition({ id, read, onWorkflow }: { id: string; read: ExplorerRead; onWorkflow: (id: string) => void }) {
  const { state, retry, resource, reading } = read;
  const settled = !reading && (state.state === "ready" || state.state === "unavailable");
  const focus = useReportRetryFocus(id, settled, retry, { owner: resource, reading });
  const spec = state.state === "ready" ? state.spec : state.state === "refused" ? state.previous : undefined;
  const refused = state.state === "refused";
  return <section ref={focus.attachRegion} tabIndex={-1} aria-label="Workflow definition" aria-busy={reading && spec !== undefined || undefined} className={`flex min-w-0 flex-col gap-[var(--ds-space-page-heading-content)] ${dsFocus}`} onBlur={focus.cancel}>
    {refused && spec !== undefined && !focus.joining && <FailureNotice
      sentence={`Workflow definition unavailable. ${formatErrorCatalogFailure(state.failure).text}`}
      action={{ label: "Retry", ref: focus.action, onClick: focus.run }} />}
    {spec !== undefined ? <ExplorerSpecView key={id} spec={spec} onWorkflow={onWorkflow} blocked={reading || refused} />
      : state.state === "unavailable" ? <EmptyState title="Workflow unavailable" description={state.reason} />
      : refused && !focus.joining ? <EmptyState title={<span role="alert">Couldn’t read the workflow definition.</span>}
        description={formatErrorCatalogFailure(state.failure).text}
        action={<Button ref={focus.action} onClick={focus.run}>Retry</Button>} />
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
    <EmptyState title="No workflows to show" description="Workflows appear here when your version of Relay includes them." />
  </ExplorerPage>;
  return <ExplorerPage workflowId={workflowId} workflows={workflows} onWorkflow={setWorkflowId}>
    <ExplorerDefinition id={JSON.stringify([generation, workflowId, version])} read={read} onWorkflow={setWorkflowId} />
  </ExplorerPage>;
}
