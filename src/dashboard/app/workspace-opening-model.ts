import type { CommandRecoveryEntry } from "../surfaces/shared/actions/command-recovery-model.js";
import type { QueueView } from "./queue-view-model.js";
import { useAssistantTargetOpening } from "./workspace-assistant-target-model.js";
import type { WorkspaceBase } from "./workspace-base-model.js";
import { useWorkspaceInbox } from "./workspace-inbox-model.js";
import { useBulkResults, useNotificationOpening } from "./workspace-notification-model.js";
import { useWorkspaceQueue } from "./workspace-queue-model.js";
import { useRelatedRunOpening } from "./workspace-related-run-model.js";
import { useCommandConfirmation, useRunActions } from "./workspace-run-action-model.js";
import { useSearchActions, useWorkspaceSearch } from "./workspace-search-model.js";

export function useWorkspaceOpening(base: WorkspaceBase, queueView: QueueView, recovery: readonly CommandRecoveryEntry[]) {
  const { catalog, dayView, rows, workflow, launch, navigation, commands } = base, { labelOf } = workflow;
  const openRelatedRun = useRelatedRunOpening(base);
  const openAssistantTarget = useAssistantTargetOpening({ ...base, activeWorkflowId: rows.activeWorkflowId, today: dayView.today });
  const confirmation = useCommandConfirmation(base);
  const actions = useRunActions(base, confirmation);
  const queue = useWorkspaceQueue({ ...base, actions, openRelatedRun, queueView });
  const search = useWorkspaceSearch({ ...base, labelOf });
  const bulk = useBulkResults(catalog.harness?.bulkOutcome);
  const inbox = useWorkspaceInbox({ ...base, labelOf, local: { recovery, commandResults: commands.commandResults, bulk: bulk.latest } });
  const openNotification = useNotificationOpening({ ...base, onFilter: queueView.onFilter }, bulk.review);
  const searchActions = useSearchActions(launch, navigation, openNotification);
  return { openRelatedRun, openAssistantTarget, confirmation, actions, queue, search, bulk, inbox, openNotification, searchActions };
}
