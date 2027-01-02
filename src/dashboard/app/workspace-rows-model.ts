import { useMemo, useRef } from "react";
import { isQueueTopLevel } from "../../models/dashboard/queue-parent.js";
import { queueCards } from "../surfaces/queue/queue-filter-model.js";
import { queueScopeWorkflow } from "../surfaces/queue/queue-items-model.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import { useSelectedWorkflow } from "../surfaces/shell/shell-model.js";
import type { AppRouteState } from "./navigation/url-state.js";
import { readWorkflowSource, storedRunWorkflowSource, workflowSource } from "./workflow-sources.js";
import type { WorkspaceCatalog } from "./workspace-catalog-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { WorkspaceEpoch } from "./workspace-input.js";

const NO_QUEUE_ROWS: readonly QueueSurfaceWire[] = Object.freeze([]);

export type WorkspaceRows = ReturnType<typeof useWorkspaceRows>;

function useShownRows({ shown }: WorkspaceDay, { dataSources, workflows }: WorkspaceCatalog) {
  const runRows = useMemo(() => shown?.queueSurfaces.map(row =>
    row.workflowUnavailable !== true && storedRunWorkflowSource(row, dataSources) === "unavailable"
      ? { ...row, workflowUnavailable: true as const, actions: [] } : row), [shown, dataSources]);
  const workflowRows = useMemo(() => runRows?.filter(row => storedRunWorkflowSource(row, dataSources) !== "hidden"), [runRows, dataSources]);
  return useMemo(() => {
    const unavailableScopes = new Set<string>(workflowRows?.filter(row => row.workflowUnavailable && isQueueTopLevel(row)).map(row => row.workflowId));
    const starts = shown?.failedStarts?.filter(({ workflowId }) => {
      const source = readWorkflowSource(workflowId, dataSources);
      if (source === "hidden") return false;
      if (source === "unavailable" || !workflows.some(flow => flow.id === workflowId)) unavailableScopes.add(workflowId);
      return true;
    });
    return { runRows, starts, unavailableScopes, shownQueueRows: workflowRows ?? NO_QUEUE_ROWS };
  }, [runRows, workflowRows, shown, dataSources, workflows]);
}

function useLogRow(epoch: WorkspaceEpoch, route: AppRouteState, dayView: WorkspaceDay, runRows: readonly QueueSurfaceWire[] | undefined) {
  const { client } = epoch, actorId = epoch.bootstrap.actor.id, { day, loading } = dayView, stream = dayView.state.stream ?? dayView.state.request;
  const identity = useMemo(() => ({ client, epoch, actorId, day, runId: route.run, stream }), [client, epoch, actorId, day, route.run, stream]);
  const routed = runRows?.find(row => row.runId === route.run);
  const selected = dayView.served === undefined ? undefined : routed;
  const retained = useRef<{ identity: object; row: QueueSurfaceWire } | undefined>(undefined);
  if (selected !== undefined) retained.current = { identity, row: selected };
  else if (!loading || retained.current?.identity !== identity) retained.current = undefined;
  const held = selected === undefined && loading ? retained.current?.row ?? routed : undefined;
  const heldView = useMemo(() => held === undefined ? undefined : { ...held, actions: [] }, [held]);
  return { selectedRow: selected, logRow: selected ?? heldView, heldLogRow: held };
}

export function useWorkspaceRows(epoch: WorkspaceEpoch, route: AppRouteState, catalog: WorkspaceCatalog, dayView: WorkspaceDay) {
  const { workflows } = catalog;
  const served = workflows.filter(flow => workflowSource(flow.id, catalog.composition.sources) === "served");
  const { selectedWorkflowId, setSelectedWorkflowId, canSelectWorkflowId } = useSelectedWorkflow(served.length > 0 ? served : catalog.workflowCatalog);
  const { runRows, starts, unavailableScopes, shownQueueRows } = useShownRows(dayView, catalog);
  const { selectedRow, logRow, heldLogRow } = useLogRow(epoch, route, dayView, runRows);
  const requested = (selectedRow === undefined ? undefined : queueScopeWorkflow(selectedRow, runRows ?? NO_QUEUE_ROWS)) ?? route.view?.workflow;
  const activeWorkflowId = requested !== undefined && !unavailableScopes.has(requested) ? requested : selectedWorkflowId;
  const queueAvailable = workflows.some(workflow => workflow.id === activeWorkflowId)
    || unavailableScopes.size > 0 || shownQueueRows.some(row => row.workflowId === activeWorkflowId && row.parent !== null);
  const cards = useMemo(() => queueCards(shownQueueRows), [shownQueueRows]);
  return { runRows, cards, starts, unavailableScopes, shownQueueRows, queueRows: dayView.served === undefined ? NO_QUEUE_ROWS : shownQueueRows,
    selectedRow, logRow, heldLogRow, activeWorkflowId, queueAvailable, canSelectWorkflowId, chooseWorkflow: setSelectedWorkflowId };
}
