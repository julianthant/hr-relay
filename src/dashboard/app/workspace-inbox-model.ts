import { useDashboardReadOnlyReason } from "../state/client-context-model.js";
import { useState } from "react";
import type { FrontendBootstrapWire } from "../../models/dashboard/bootstrap.js";
import { inboxMessage, useInboxWiring, type InboxWiring } from "../state/inbox-wiring-adapter.js";
import { withCommandNotices, type NotificationItem } from "../surfaces/notifications/notifications-view-model.js";
import { bulkResultNotice } from "../surfaces/queue/queue-toolbar-model.js";
import { commandResultDetail, commandResultTitle, type CommandResultFeedEntry } from "../surfaces/shared/actions/actions-model.js";
import { recoveryDetail, recoveryTitle, type CommandRecoveryEntry } from "../surfaces/shared/actions/command-recovery-model.js";
import type { BulkBatchOutcome } from "./commands/bulk-dispatch.js";
import type { WorkspaceCatalog } from "./workspace-catalog-model.js";
import type { WorkspaceScope } from "./workspace-command-scope-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { WorkspaceRows } from "./workspace-rows-model.js";

type InboxInput = Readonly<{ boot: FrontendBootstrapWire; commandScope: WorkspaceScope; catalog: WorkspaceCatalog; dayView: WorkspaceDay; rows: WorkspaceRows;
  labelOf: (workflowId: string) => string; commands: Readonly<{ commandResults: readonly CommandResultFeedEntry[] }> }>;

const noHarnessInbox = (): undefined => undefined;
const withId = (ids: ReadonlySet<string>, ...added: readonly string[]): ReadonlySet<string> => new Set([...ids, ...added]);

function recoveryNotice(entry: CommandRecoveryEntry): NotificationItem {
  return { id: `command:${entry.inFlightKey}`, kind: "command", priority: true, standing: true, first: true, title: recoveryTitle(entry), subject: "", workflow: "",
    detail: recoveryDetail(entry), tone: "warning", age: "Just now", read: false, action: "", destination: { kind: "none" } };
}

function resultNotice(entry: CommandResultFeedEntry): NotificationItem {
  const conflict = entry.settlement.reason === "conflict";
  return { id: `command-result:${entry.id}`, kind: "command", priority: true, title: commandResultTitle(entry), subject: "", workflow: "",
    detail: commandResultDetail(entry), tone: conflict ? "warning" : "danger", age: entry.clock, read: false,
    action: conflict ? "Refresh row" : "Open run", destination: { kind: "local-command-result", id: entry.id } };
}

function localNotices(recovery: readonly CommandRecoveryEntry[], commandResults: readonly CommandResultFeedEntry[], bulk: BulkBatchOutcome | null): readonly NotificationItem[] {
  return [...recovery.map(recoveryNotice), ...commandResults.map(resultNotice), ...(bulk === null ? [] : [bulkResultNotice(bulk)])];
}

function useLocalNotices(inbox: InboxWiring, recovery: readonly CommandRecoveryEntry[], commandResults: readonly CommandResultFeedEntry[], bulk: BulkBatchOutcome | null): InboxWiring {
  const writable = useDashboardReadOnlyReason() === undefined;
  const [read, setRead] = useState<ReadonlySet<string>>(() => new Set());
  const [cleared, setCleared] = useState<ReadonlySet<string>>(() => new Set());
  const notices = localNotices(recovery, commandResults, bulk).filter(notice => !cleared.has(notice.id));
  const ids = new Set(notices.map(notice => notice.id));
  const mark = (id: string, isRead: boolean): void => setRead(previous => isRead ? withId(previous, id) : new Set([...previous].filter(entry => entry !== id)));
  return { ...inbox,
    state: withCommandNotices(inbox.state, notices.map(notice => read.has(notice.id) ? { ...notice, read: true } : notice)),
    open: (item, navigation) => {
      if (!ids.has(item.id)) inbox.open(item, navigation);
      else if (item.destination.kind === "none") navigation.refused(inboxMessage("NOTIFICATION_TARGET_UNAVAILABLE"));
      else navigation.navigate(item.destination, () => {
        navigation.opened();
        if (writable) mark(item.id, true);
      }, navigation.refused, navigation);
    },
    canAct: id => ids.has(id) || inbox.canAct(id),
    canClear: id => writable && (ids.has(id) || inbox.canClear(id)),
    control: async (id, action) => {
      if (!writable) return false;
      if (!ids.has(id)) return inbox.control(id, action);
      if (action === "read" || action === "unread") mark(id, action === "read");
      return true;
    },
    readAll: async () => {
      if (!writable) return;
      setRead(previous => withId(previous, ...ids));
      await inbox.readAll();
    },
    clear: async (...chosen) => {
      if (!writable || notices.some(notice => notice.standing === true && chosen.includes(notice.id))) return false;
      setCleared(previous => withId(previous, ...chosen.filter(id => ids.has(id))));
      const served = chosen.filter(id => !ids.has(id));
      return served.length === 0 || inbox.clear(...served);
    },
    clearAll: async show => {
      if (!writable) return;
      const local = notices.filter(notice => notice.standing !== true && (show === "all" || !(notice.read || read.has(notice.id)))).map(notice => notice.id);
      setCleared(previous => withId(previous, ...local));
      return inbox.clearAll(show);
    } };
}

export function useWorkspaceInbox(input: InboxInput, recovery: readonly CommandRecoveryEntry[], bulk: BulkBatchOutcome | null): InboxWiring {
  const { boot, commandScope, catalog, dayView, rows, labelOf } = input;
  const harnessInbox = (catalog.harness?.useInbox ?? noHarnessInbox)({
    day: dayView.day, nowIso: dayView.clock.now(), anchorIso: boot.serverClock.now, rows: !catalog.servesRuns || dayView.served ? rows.queueRows : undefined,
    workflowLabel: labelOf, unavailable: dayView.problem ?? (dayView.failed ? dayView.failureText : undefined),
  });
  const servedInbox = useInboxWiring({ client: commandScope.client, enabled: harnessInbox === undefined, binding: commandScope.inboxBinding });
  return useLocalNotices(harnessInbox ?? servedInbox, recovery, input.commands.commandResults, bulk);
}

export function priorityUnread({ state }: InboxWiring): number {
  return state.state === "ready" ? state.items.filter(item => !item.read && item.priority === true).length : 0;
}
