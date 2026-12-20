import { useMemo, useState } from "react";
import { useViewState } from "../../app/navigation/view-route-model.js";
import type { DashboardClient } from "../../client/index.js";
import { Button, EmptyState, Notice } from "../../ds/ui.js";
import { useExplorerWiring } from "../../state/explorer-wiring-adapter.js";
import { formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { ExplorerWorkflowWire } from "../../../models/dashboard/explorer.js";
import { dsFocus } from "../../ds/theme/tokens.js";
import { useReportRetryFocus } from "../shared/report-retry-focus-model.js";
import { LoadingRegion } from "../shared/loading/loading.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { explorerMainWorkflowId, explorerPickerEntries } from "./explorer-picker-model.js";
import { ExplorerPage, ExplorerSpecView } from "./explorer-spec-view.js";

function startingChoice(catalog: readonly WorkflowCatalogEntry[], startingWorkflow: string | undefined): string {
  return startingWorkflow ?? catalog.find(entry => entry.source === "served")?.id ?? "";
}

export function WorkflowExplorer({ catalog, client, startingWorkflow }: { catalog: readonly WorkflowCatalogEntry[]; client?: DashboardClient; startingWorkflow?: string }) {
  const [chosen, setWorkflowId] = useViewState("explorerWorkflow", startingChoice(catalog, startingWorkflow));
  const [known, setKnown] = useState<readonly ExplorerWorkflowWire[] | undefined>();
  const workflows = useMemo(() => explorerPickerEntries(catalog), [catalog]);
  const workflowId = explorerMainWorkflowId(chosen, workflows, known);
  const registered = catalog.find(entry => entry.id === workflowId && entry.source === "served");
  const { state, retry, workflows: wire } = useExplorerWiring(client, workflowId, registered?.served?.version);
  const focus = useReportRetryFocus(workflowId ?? "", state.state === "refused" ? "failed" : state.state === "loading" || state.state === "idle" ? "loading" : "ready", retry);
  if (wire !== undefined && wire !== known) setKnown(wire);
  if (workflowId === undefined) return <EmptyState title="Workflow unavailable" description="No workflow is registered to inspect." />;
  const spec = state.state === "ready" ? state.spec : state.state === "refused" ? state.previous : undefined;
  return <>{state.state === "refused" && spec !== undefined && <Notice tone="warning" title="Workflow definition unavailable" description={formatErrorCatalogFailure(state.failure).text} />}
    <ExplorerPage workflowId={workflowId} workflows={workflows} onWorkflow={setWorkflowId}>
      <div ref={focus.region} tabIndex={-1} role="group" aria-label="Workflow definition" className={`flex min-w-0 flex-col gap-[var(--ds-space-page-heading-content)] ${dsFocus}`} onBlur={focus.cancel}>
        {spec !== undefined ? <ExplorerSpecView key={workflowId} spec={spec} onWorkflow={setWorkflowId} />
          : state.state === "unavailable" ? <EmptyState title="Workflow unavailable" description={state.reason} />
          : state.state === "refused" ? <EmptyState title={<span role="alert">Couldn’t read the workflow definition.</span>}
            description={formatErrorCatalogFailure(state.failure).text}
            action={<Button ref={focus.action} onClick={focus.run}>Retry</Button>} />
          : <LoadingRegion label="Loading workflow definition">{null}</LoadingRegion>}
      </div>
    </ExplorerPage></>;
}
