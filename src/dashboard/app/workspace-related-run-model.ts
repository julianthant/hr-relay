import { useCallback, useRef, type RefObject } from "react";
import type { DashboardDayWire } from "../../models/dashboard/projection.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import type { QueueHandlers } from "../surfaces/queue/queue.js";
import { notificationTargetUnavailable, resolveRunNavigation, runDetailMatches, type RunNavigation } from "./navigation/run-navigation.js";
import type { AppRouteState } from "./navigation/url-state.js";
import type { RouteSetter } from "./navigation/view-route-model.js";
import { storedRunWorkflowSource } from "./workflow-sources.js";
import type { WorkspaceCatalog } from "./workspace-catalog-model.js";
import type { WorkspaceScope } from "./workspace-command-scope-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { ShowToast } from "./workspace-input.js";
import type { WorkspaceNavigation } from "./workspace-navigation-model.js";
import type { WorkspaceRows } from "./workspace-rows-model.js";
import { openResolvedRun } from "./workspace-run-opening.js";
import type { WorkspaceWorkflow } from "./workspace-workflow-model.js";

type RelatedTarget = Parameters<NonNullable<QueueHandlers["onOpenLinked"]>>[0];
type RelatedLink = Readonly<{ owner: QueueSurfaceWire; target: RelatedTarget; day: string }>;
type LinkAuthority = Readonly<{ canSelectWorkflowId: (id: string) => boolean; dataSources: WorkspaceCatalog["dataSources"] }>;
type RelatedRunInput = Readonly<{ commandScope: WorkspaceScope; dayView: WorkspaceDay; catalog: WorkspaceCatalog; rows: WorkspaceRows; workflow: WorkspaceWorkflow;
  navigation: WorkspaceNavigation; routeRef: RefObject<AppRouteState>; setRoute: RouteSetter; toast: ShowToast }>;

function linkStillServed(served: DashboardDayWire | undefined, { owner, target, day }: RelatedLink): boolean {
  const row = served?.queueSurfaces.find(candidate => candidate.runId === owner.runId), targetKey = canonicalJsonStringify(target);
  if (row === undefined || served?.day !== day || row.workflowId !== owner.workflowId || row.traceId !== owner.traceId
    || row.attempt !== owner.attempt || row.rowRevision !== owner.rowRevision) return false;
  return owner.parent === target ? row.parent !== null && canonicalJsonStringify(row.parent) === targetKey
    : row.linkedRuns.some(link => canonicalJsonStringify(link) === targetKey);
}

function childReciprocates(row: QueueSurfaceWire, { owner, day }: RelatedLink): boolean {
  return row.parent?.runId === owner.runId && row.parent.workflowId === owner.workflowId && row.parent.panelKind === owner.panelKind && row.parent.partitionDay === day;
}

function parentReciprocates(row: QueueSurfaceWire, { owner, target, day }: RelatedLink): boolean {
  if (owner.parent?.runId !== row.runId || owner.parent.workflowId !== row.workflowId || owner.parent.partitionDay !== target.partitionDay) return false;
  const reciprocal = row.linkedRuns.find(link => link.runId === owner.runId);
  return reciprocal === undefined || reciprocal.workflowId === owner.workflowId && reciprocal.panelKind === owner.panelKind && reciprocal.partitionDay === day;
}

function linkOpens({ canSelectWorkflowId, dataSources }: LinkAuthority, link: RelatedLink, row: QueueSurfaceWire): boolean {
  const { owner, target } = link;
  if (row.workflowId !== target.workflowId || row.panelKind !== target.panelKind
    || row.parent === null && !canSelectWorkflowId(row.workflowId) && storedRunWorkflowSource(row, dataSources) !== "unavailable") return false;
  return owner.parent === target ? parentReciprocates(row, link) : childReciprocates(row, link);
}

async function resolveRelatedRun(client: WorkspaceScope["client"], authority: () => LinkAuthority, link: RelatedLink, origin: AppRouteState): Promise<RunNavigation> {
  const refused: RunNavigation = { state: "refused", message: notificationTargetUnavailable() };
  try {
    const detail = await client.runDetail(link.owner.runId);
    if (!runDetailMatches(detail, link.owner)) return refused;
    return await resolveRunNavigation(client, { kind: "run", runId: link.target.runId, day: link.target.partitionDay }, origin, (_id, row) => linkOpens(authority(), link, row));
  } catch { return refused; }
}

export function useRelatedRunOpening({ commandScope, dayView, catalog, rows, workflow, navigation, routeRef, setRoute, toast }: RelatedRunInput) {
  const { client, scope, currentScope } = commandScope, { day, served } = dayView, { dataSources } = catalog;
  const { canSelectWorkflowId } = rows, { activate } = workflow, { leaveSettings } = navigation;
  const requests = useRef(0);
  const live = useRef({ served, canSelectWorkflowId, dataSources, activate });
  live.current = { served, canSelectWorkflowId, dataSources, activate };
  return useCallback((target: RelatedTarget): void => {
    const request = ++requests.current, origin = routeRef.current;
    const owner = served?.queueSurfaces.find(row => row.parent === target || row.linkedRuns.includes(target));
    if (owner === undefined) return;
    const link = { owner, target, day };
    openResolvedRun({
      resolve: () => resolveRelatedRun(client, () => live.current, link, origin),
      current: () => requests.current === request && currentScope.current === scope && routeRef.current === origin && linkStillServed(live.current.served, link),
      open: result => {
        if (result.state === "refused") {
          toast({ tone: "danger", title: "Workflow unavailable", description: result.message });
          return false;
        }
        if (live.current.canSelectWorkflowId(target.workflowId) && !live.current.activate(target.workflowId)) return false;
        setRoute({ ...result.route, view: { ...result.route.view, queueMember: undefined } });
        return true;
      },
      leaveSettings, settingsOpen: origin.settings !== undefined,
    });
  }, [client, scope, currentScope, day, served, leaveSettings, routeRef, setRoute, toast]);
}
