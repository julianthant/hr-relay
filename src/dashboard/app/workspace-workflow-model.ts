import { useCallback, useLayoutEffect, useMemo } from "react";
import type { DashboardDayWire } from "../../models/dashboard/projection.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../models/dashboard/projection.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import { usePersonPreferences } from "../lib/person-preferences.js";
import { PROPOSED_STATUS, dsStatusOf } from "../surfaces/shared/status/status-model.js";
import type { QueueFilterScope } from "../surfaces/queue/queue.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import { workflowStatusCounts, type StatusBucket } from "../surfaces/shell/shell-model.js";
import type { NativeRouteHistory } from "./navigation/route-history-model.js";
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

function dayNamesWorkflow(day: DashboardDayWire | undefined, id: string): boolean {
  return day?.queueSurfaces.some(row => row.parent !== null && row.workflowId === id || row.parent?.workflowId === id
    || row.surfaceKind === "operation" && row.recordMembers?.members.some(member => member.target.workflowId === id)) ?? false;
}

export function queueFilterScope(filter: readonly StatusBucket[]): QueueFilterScope | undefined {
  if (filter.length === 0 || filter.includes("all")) return undefined;
  if (filter.length === 1 && filter[0] === "needsYou") return { kind: "needsYou" };
  return { kind: "status", word: filter.map(value => value === "all" ? "all" : value === "needsYou" ? "needs you" : PROPOSED_STATUS[dsStatusOf(value)].label.toLowerCase()).join(" or ") };
}

export function useWorkflowOnScreen(history: NativeRouteHistory, workflowId: string): void {
  const saved = usePersonPreferences().state !== "loading";
  useLayoutEffect(() => {
    history.showWorkflow(saved ? workflowId : undefined);
    return () => history.showWorkflow(undefined);
  }, [history, saved, workflowId]);
}

export function useWorkspaceWorkflow({ catalog, dayView, rows, setRoute, toast }: WorkflowInput) {
  const { servedWorkflowCatalog, dataSources } = catalog, { served, shown } = dayView;
  const { runRows, activeWorkflowId, unavailableScopes, chooseWorkflow } = rows;
  const labels = useMemo(() => workflowLabels(servedWorkflowCatalog, runRows ?? []), [servedWorkflowCatalog, runRows]);
  const labelOf = useCallback((workflowId: string): string => labels.get(workflowId) ?? workflowId, [labels]);
  const activate = useCallback((id: string): boolean => {
    if (chooseWorkflow(id) || dayNamesWorkflow(served, id)) return true;
    toast({ tone: "danger", title: "Workflow unavailable", description: workflowUnavailableText() });
    return false;
  }, [chooseWorkflow, toast, served]);
  const select = useCallback((next: string): boolean => {
    if (next === activeWorkflowId) return true;
    if (!activate(next)) return false;
    setRoute(current => ({ ...current, run: undefined, section: undefined, view: { ...current.view, workflow: next } }));
    return true;
  }, [activeWorkflowId, setRoute, activate]);
  const statusBuckets = useMemo(() => workflowStatusCounts(shown?.workflowCounts ?? [], activeWorkflowId, unavailableScopes), [shown, activeWorkflowId, unavailableScopes]);
  const servedCounts = useMemo(() => {
    const childWorkflows = new Set(shown?.queueSurfaces.filter(row => row.parent !== null).map(row => row.workflowId));
    return shown?.workflowCounts.filter(count => childWorkflows.has(count.workflowId) || servesWorkflowRuns(readWorkflowSource(count.workflowId, dataSources)));
  }, [shown, dataSources]);
  return { labelOf, activate, select, statusBuckets, servedCounts };
}
