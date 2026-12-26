import { useCallback, useMemo, useRef, useState } from "react";
import { useQueueWiring } from "../state/queue-wiring-adapter.js";
import { groupChoices, shownGrouping } from "../surfaces/queue/queue-grouping-model.js";
import { attentionQueueKeys, queueKeyboardEntries, visibleQueueKeys } from "../surfaces/queue/queue-keyboard-model.js";
import { memberTarget } from "../surfaces/queue/queue-members-fold-model.js";
import { queueMemberKey } from "../surfaces/queue/queue-members-model.js";
import { useGlobalKeys } from "./navigation/global-keys.js";
import { activeTakeover, type AppRouteState } from "./navigation/url-state.js";
import type { QueueView } from "./queue-view-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { WorkspaceLaunch, WorkspaceNavigation } from "./workspace-navigation-model.js";
import type { useRelatedRunOpening } from "./workspace-related-run-model.js";
import type { WorkspaceRows } from "./workspace-rows-model.js";
import type { useRunActions } from "./workspace-run-action-model.js";
import { queueFilterScope } from "./workspace-workflow-model.js";

type QueueBase = Readonly<{ route: AppRouteState; dayView: WorkspaceDay; rows: WorkspaceRows; navigation: WorkspaceNavigation; launch: WorkspaceLaunch }>;

type QueueCalls = Pick<Parameters<typeof useQueueWiring>[0], "selectRun" | "openRelatedRun" | "openMember" | "onWells" | "setBatchGrouping" | "runQueueAction" | "renameTitle">;

function useSteadyCalls(calls: QueueCalls): QueueCalls {
  const latest = useRef(calls);
  latest.current = calls;
  const renames = calls.renameTitle !== undefined;
  return useMemo((): QueueCalls => ({
    selectRun: (runId, partitionDay) => latest.current.selectRun(runId, partitionDay),
    openRelatedRun: link => latest.current.openRelatedRun(link),
    openMember: member => latest.current.openMember?.(member),
    onWells: next => latest.current.onWells(next),
    setBatchGrouping: (batch, grouped) => latest.current.setBatchGrouping(batch, grouped),
    runQueueAction: (action, target) => latest.current.runQueueAction(action, target),
    renameTitle: renames ? (runId, name) => latest.current.renameTitle?.(runId, name) : undefined,
  }), [renames]);
}

export function useWorkspaceQueue({ route, dayView, rows, navigation, launch }: QueueBase, actions: ReturnType<typeof useRunActions>,
  openRelatedRun: ReturnType<typeof useRelatedRunOpening>, queueView: QueueView) {
  const { selectRun, openQueueMember } = navigation, { filter, openWells, onWells, sort, order } = queueView;
  const queueMember = route.view?.queueMember;
  const calls = useSteadyCalls({ selectRun, openRelatedRun, openMember: openQueueMember, onWells, setBatchGrouping: actions.setBatchGrouping,
    runQueueAction: actions.runQueueAction, renameTitle: actions.renameTitle });
  const { surfaces, outcomes, viewState, sortNowIso, queueHandlers, actionsOf } = useQueueWiring({
    allRows: rows.runRows, attemptHistory: dayView.shown?.attemptHistory, rows: rows.shownQueueRows, activeWorkflowId: rows.activeWorkflowId,
    kept: dayView.served === undefined, filter, selectedRunId: route.run, openWells, now: dayView.clock.now, sort, selectedMember: queueMember, ...calls,
  });
  const groups = useMemo(() => groupChoices(surfaces), [surfaces]);
  const group = shownGrouping(queueView.group, groups);
  const entries = useMemo(() => new Map(queueKeyboardEntries(surfaces, sort, sortNowIso, { order, group }).map(entry => [entry.key, entry])), [surfaces, sort, sortNowIso, order, group]);
  const [keyMoves, setKeyMoves] = useState(0);
  const onSelectQueueKey = useCallback((key: string) => {
    setKeyMoves(count => count + 1);
    const entry = entries.get(key);
    if (entry === undefined) throw new Error("queue-keyboard-target-unavailable");
    if (entry.kind === "record") openQueueMember(memberTarget(entry.member));
    else selectRun(entry.runId);
  }, [entries, openQueueMember, selectRun]);
  const visibleKeys = useMemo(() => visibleQueueKeys(surfaces, sort, sortNowIso, { order, group }), [surfaces, sort, sortNowIso, order, group]);
  const attentionKeys = useMemo(() => attentionQueueKeys(surfaces, sort, sortNowIso, { order, group }), [surfaces, sort, sortNowIso, order, group]);
  useGlobalKeys({
    queueVisible: activeTakeover(route) === "none" && dayView.served !== undefined, onStartRun: launch.openStart,
    visibleQueueKeys: visibleKeys, attentionQueueKeys: attentionKeys,
    selectedQueueKey: queueMember === undefined ? route.run : queueMemberKey(queueMember), onSelectQueueKey,
  });
  const scope = JSON.stringify([dayView.day, rows.activeWorkflowId, filter, queueView.group, keyMoves]);
  const { starts, activeWorkflowId, unavailableScopes } = rows;
  const listing = useMemo(() => {
    const failedStarts = starts?.filter(row => (row.workflowId === activeWorkflowId || unavailableScopes.has(row.workflowId)) &&
      (!filter.length || filter.some(value => value === "all" || value === "needsYou" || value === row.status)));
    return { sort, order, group, sortNowIso, filter: queueFilterScope(filter), scope, ...(failedStarts ? { failedStarts } : {}) };
  }, [sort, order, group, sortNowIso, filter, scope, starts, activeWorkflowId, unavailableScopes]);
  return { surfaces, outcomes, viewState, queueHandlers, actionsOf, listing, group, groups };
}
