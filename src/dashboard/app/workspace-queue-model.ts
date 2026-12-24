import { useCallback, useMemo, useState } from "react";
import { useQueueWiring } from "../state/queue-wiring-adapter.js";
import { attentionQueueKeys, queueKeyboardEntries, visibleQueueKeys } from "../surfaces/queue/queue-keyboard-model.js";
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

export function useWorkspaceQueue({ route, dayView, rows, navigation, launch }: QueueBase, actions: ReturnType<typeof useRunActions>,
  openRelatedRun: ReturnType<typeof useRelatedRunOpening>, queueView: QueueView) {
  const { selectRun, openQueueMember } = navigation, { filter, openWells, onWells, sort, order, group } = queueView;
  const queueMember = route.view?.queueMember;
  const { surfaces, outcomes, viewState, sortNowIso, queueHandlers, actionsOf } = useQueueWiring({
    allRows: rows.runRows, attemptHistory: dayView.shown?.attemptHistory, rows: rows.shownQueueRows, activeWorkflowId: rows.activeWorkflowId,
    kept: dayView.served === undefined, filter, selectedRunId: route.run, openWells, now: dayView.clock.now, sort, selectRun, openRelatedRun,
    selectedMember: queueMember, openMember: openQueueMember, onWells, setBatchGrouping: actions.setBatchGrouping,
    runQueueAction: actions.runQueueAction, renameTitle: actions.renameTitle,
  });
  const entries = useMemo(() => new Map(queueKeyboardEntries(surfaces, sort, sortNowIso, { order, group }).map(entry => [entry.key, entry])), [surfaces, sort, sortNowIso, order, group]);
  const [keyMoves, setKeyMoves] = useState(0);
  const onSelectQueueKey = useCallback((key: string) => {
    setKeyMoves(count => count + 1);
    const entry = entries.get(key);
    if (entry === undefined) throw new Error("queue-keyboard-target-unavailable");
    if (entry.kind === "record") openQueueMember(entry.member);
    else selectRun(entry.runId);
  }, [entries, openQueueMember, selectRun]);
  const visibleKeys = useMemo(() => visibleQueueKeys(surfaces, sort, sortNowIso, { order, group }), [surfaces, sort, sortNowIso, order, group]);
  const attentionKeys = useMemo(() => attentionQueueKeys(surfaces, sort, sortNowIso, { order, group }), [surfaces, sort, sortNowIso, order, group]);
  useGlobalKeys({
    queueVisible: activeTakeover(route) === "none" && dayView.served !== undefined, onStartRun: launch.openStart,
    visibleQueueKeys: visibleKeys, attentionQueueKeys: attentionKeys,
    selectedQueueKey: queueMember === undefined ? route.run : queueMemberKey(queueMember), onSelectQueueKey,
  });
  const scope = JSON.stringify([dayView.day, rows.activeWorkflowId, filter, keyMoves]);
  const listing = useMemo(() => ({ sort, order, group, sortNowIso, filter: queueFilterScope(filter), scope }), [sort, order, group, sortNowIso, filter, scope]);
  return { surfaces, outcomes, viewState, queueHandlers, actionsOf, listing };
}
