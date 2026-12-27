import { useCallback, useRef } from "react";
import type { CommandRecoveryEntry } from "../surfaces/shared/actions/command-recovery-model.js";
import { activeTakeover, type AppRouteState } from "./navigation/url-state.js";
import type { QueueView } from "./queue-view-model.js";
import { useAssistantTargetOpening } from "./workspace-assistant-target-model.js";
import type { WorkspaceBase } from "./workspace-base-model.js";
import { useWorkspaceInbox } from "./workspace-inbox-model.js";
import { useBulkResults, useNotificationOpening, type OpeningOrigin } from "./workspace-notification-model.js";
import { useWorkspaceQueue } from "./workspace-queue-model.js";
import { useRelatedRunOpening } from "./workspace-related-run-model.js";
import { useCommandConfirmation, useRunActions } from "./workspace-run-action-model.js";
import { useSearchActions, useWorkspaceSearch } from "./workspace-search-model.js";

export function useWorkspaceOpening(base: WorkspaceBase, queueView: QueueView, recovery: readonly CommandRecoveryEntry[]) {
  const { route, catalog, dayView, rows, workflow, launch, navigation } = base, { labelOf } = workflow;
  const openRelatedRun = useRelatedRunOpening(base);
  const openAssistantTarget = useAssistantTargetOpening({ ...base, activeWorkflowId: rows.activeWorkflowId, today: dayView.today });
  const confirmation = useCommandConfirmation(base);
  const actions = useRunActions(base, confirmation);
  const queue = useWorkspaceQueue(base, actions, openRelatedRun, queueView);
  const search = useWorkspaceSearch({ ...base, labelOf });
  const bulk = useBulkResults(catalog.harness?.bulkOutcome);
  const inbox = useWorkspaceInbox({ ...base, labelOf }, recovery, bulk.latest);
  const pendingRunFocus = useRef<AppRouteState | undefined>(undefined);
  const { scope } = base.commandScope;
  const committed = useRef<OpeningOrigin | undefined>(undefined);
  const focusOpenedRun = useCallback((main: HTMLElement | null) => {
    if (!main) {
      committed.current?.pending?.abort();
      committed.current = undefined;
      return;
    }
    committed.current = { route, scope };
    const target = pendingRunFocus.current;
    pendingRunFocus.current = undefined;
    if (target && route.run === target.run && route.day === target.day && route.section === target.section
      && activeTakeover(route) === "none" && !route.start && document.activeElement === document.body) {
      main.focus({ preventScroll: true });
    }
  }, [route, scope]);
  const openNotification = useNotificationOpening({ ...base, committed, pendingRunFocus, onFilter: queueView.onFilter }, bulk.review);
  const searchActions = useSearchActions(launch, navigation, openNotification);
  return { openRelatedRun, openAssistantTarget, confirmation, actions, queue, search, bulk, inbox, openNotification, focusOpenedRun, searchActions };
}
