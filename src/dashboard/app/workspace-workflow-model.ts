import { useCallback, useMemo, useRef } from "react";
import type { DashboardDayWire } from "../../models/dashboard/projection.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../models/dashboard/projection.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import { PROPOSED_STATUS, dsStatusOf } from "../surfaces/shared/status/status-model.js";
import type { QueueFilterScope } from "../surfaces/queue/queue.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import { queueCardCounts } from "../surfaces/queue/queue-filter-model.js";
import type { StatusBucket } from "../surfaces/shell/shell-model.js";
import type { RouteSetter } from "./navigation/view-route-model.js";
import { readWorkflowSource, servesWorkflowRuns } from "./workflow-sources.js";
import type { WorkspaceCatalog } from "./workspace-catalog-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { ShowToast } from "./workspace-input.js";
import type { WorkspaceRows } from "./workspace-rows-model.js";

type WorkflowInput = Readonly<{ catalog: WorkspaceCatalog; dayView: WorkspaceDay; rows: WorkspaceRows; setRoute: RouteSetter; toast: ShowToast }>;
export type WorkspaceWorkflow = ReturnType<typeof useWorkspaceWorkflow>;

export const workflowUnavailableText = (): string => formatErrorCatalogFailure(createErrorCatalogFailure("DASHBOARD_WORKFLOW_UNAVAILABLE", {})).text;

function rowLabels(row: QueueSurfaceWire): readonly (readonly [string, string])[] {
  const parent = row.parent === null ? [] : [[row.parent.workflowId, row.parent.label] as const];
  const members = row.surfaceKind === "operation" ? row.recordMembers?.members ?? [] : [];
  return [...parent, ...row.linkedRuns.map(link => [link.workflowId, link.label] as const), ...members.map(({ target }) => [target.workflowId, target.label] as const)];
}

function workflowLabels(catalog: WorkspaceCatalog["servedWorkflowCatalog"], rows: readonly QueueSurfaceWire[]): ReadonlyMap<string, string> {
  return new Map<string, string>([...catalog.map(workflow => [workflow.id, workflow.label] as const), ...rows.flatMap(rowLabels),
    ...rows.filter(row => row.workflowUnavailable === true).map(row => [row.workflowId, UNAVAILABLE_WORKFLOW_LABEL] as const)]);
}

function useSteadyLabels(labels: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  const held = useRef(labels);
  if (held.current.size !== labels.size || [...labels].some(([id, label]) => held.current.get(id) !== label)) held.current = labels;
  return held.current;
}

function dayNamesWorkflow(day: DashboardDayWire | undefined, id: string): boolean {
  return day?.queueSurfaces.some(row => row.parent !== null && row.workflowId === id || row.parent?.workflowId === id
    || row.surfaceKind === "operation" && row.recordMembers?.members.some(member => member.target.workflowId === id)) ?? false;
}

export function queueFilterScope(filter: readonly StatusBucket[]): QueueFilterScope | undefined {
  if (filter.length === 0 || filter.includes("all")) return undefined;
  if (filter.length === 1 && filter[0] === "needsYou") return { kind: "needsYou" };
  return { kind: "status", word: filter.map(value => value === "all" ? "all" : value === "needsYou" ? "needs you" : PROPOSED_STATUS[dsStatusOf(value)].label.toLowerCase()).join(" or ") };
}

type WorkflowCount = DashboardDayWire["workflowCounts"][number];

function sameCount(before: WorkflowCount | undefined, after: WorkflowCount) {
  return before === after || before?.workflowId === after.workflowId && before.statusCounts.length === after.statusCounts.length
    && after.statusCounts.every(({ status, count }, index) => before.statusCounts[index].status === status && before.statusCounts[index].count === count);
}

export function useWorkspaceWorkflow({ catalog, dayView, rows, setRoute, toast }: WorkflowInput) {
  const { servedWorkflowCatalog, dataSources } = catalog, { served, shown } = dayView;
  const { runRows, activeWorkflowId, shownQueueRows, chooseWorkflow } = rows;
  const labels = useSteadyLabels(useMemo(() => workflowLabels(servedWorkflowCatalog, runRows ?? []), [servedWorkflowCatalog, runRows]));
  const labelOf = useCallback((workflowId: string): string => labels.get(workflowId) ?? workflowId, [labels]);
  const activate = useCallback((id: string): boolean => {
    if (chooseWorkflow(id) || dayNamesWorkflow(served, id)) return true;
    toast({ tone: "danger", title: "This workflow is not available" });
    return false;
  }, [chooseWorkflow, toast, served]);
  const select = useCallback((next: string): boolean => {
    if (next === activeWorkflowId) return true;
    if (!activate(next)) return false;
    setRoute(current => ({ ...current, run: undefined, section: undefined, view: { ...current.view, workflow: next } }));
    return true;
  }, [activeWorkflowId, setRoute, activate]);
  const statusBuckets = useCallback(() => queueCardCounts(shownQueueRows, activeWorkflowId), [shownQueueRows, activeWorkflowId]);
  const held = useRef<DashboardDayWire["workflowCounts"] | undefined>(undefined);
  const servedCounts = useMemo(() => {
    const counts = shown?.workflowCounts;
    if (!counts) return undefined;
    const childWorkflows = new Set(shown?.queueSurfaces.filter(row => row.parent !== null).map(row => row.workflowId));
    const visible = (count: WorkflowCount) => childWorkflows.has(count.workflowId) || servesWorkflowRuns(readWorkflowSource(count.workflowId, dataSources));
    const previous = held.current;
    let index = 0;
    const same = previous && counts.every(count => !visible(count) || sameCount(previous[index++], count));
    if (previous && same && index === previous.length) return previous;
    held.current = counts.filter(visible);
    return held.current;
  }, [shown, dataSources]);
  return { labelOf, activate, select, statusBuckets, servedCounts };
}
