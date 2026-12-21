import type { NotificationWire } from "../../models/dashboard/notification-wire.js";
import type { NotificationTarget } from "../../models/notifications/notification-target.js";
import type { NotificationCollectionTarget } from "../../models/notifications/notifications.js";
import type { CommandOutcome } from "../app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { NotificationDestination, NotificationItem } from "../surfaces/notifications/notifications-view-model.js";
import { executeNotification, heldAttempt, notificationCommand, ownsInbox, publishAction, usableInbox, type InboxAction, type InboxSession } from "./inbox-commands.js";
import { foldRows, inboxMessage, noticeTargetKey, notificationTargetMatches, shownRows } from "./inbox-rows.js";

type ControlledRow = Extract<NotificationWire, { kind: "notification" }>;
type RowRevision = Readonly<{ notificationId: string; revision: number }>;

function actionMembers({ live }: InboxSession, row: ControlledRow, action: InboxAction): readonly RowRevision[] {
  const { rows, cleared } = live.current;
  const group = action === "read" ? foldRows(shownRows(rows ?? [], cleared)).find(members => members.includes(row)) ?? [] : [];
  const repeats = group.flatMap(other => other.kind === "notification" && other !== row && other.readState !== "read" ? [{ notificationId: other.notificationId, revision: other.revision }] : []);
  return [...(row.group?.members ?? [{ notificationId: row.notificationId, revision: row.revision }]), ...repeats];
}

function heldNotice(session: InboxSession, members: readonly RowRevision[]): string | undefined {
  for (const member of members) {
    const held = heldAttempt(session, new Set([member.notificationId]));
    if (held === undefined) continue;
    return held.outcome !== undefined && "feedback" in held.outcome ? held.outcome.feedback.text : inboxMessage("NOTIFICATION_COMMAND_PENDING");
  }
  return undefined;
}

async function sendActions(session: InboxSession, owner: DashboardCommandBinding, members: readonly RowRevision[], action: InboxAction): Promise<CommandOutcome | undefined> {
  let outcome: CommandOutcome | undefined;
  for (const member of members) {
    const command = notificationCommand(session, owner, `notification-${action}`,
      { notificationId: member.notificationId, actorId: session.request.scope.actorId, expectedVersion: member.revision });
    outcome = await executeNotification(session, owner, command, settled => {
      publishAction(session, owner, action, settled);
      if (settled.kind === "conflict") session.refresh();
    });
    if (outcome.kind !== "confirmed") break;
  }
  return outcome;
}

function refreshReplacement({ live, request }: InboxSession, owner: DashboardCommandBinding): void {
  const { request: next, binding } = live.current;
  if (next !== request && next.enabled && next.client === request.client && binding.scope.client === owner.scope.client
    && binding.scope.actorId === owner.scope.actorId && binding.scope.authority === owner.scope.authority) binding.authority.dayState.refresh();
}

export async function controlNotice(session: InboxSession, id: string, action: InboxAction): Promise<boolean> {
  if (!usableInbox(session) || session.live.current.binding.scope.readOnlyReason !== undefined) return false;
  const { binding: owner, rows } = session.live.current;
  const row = rows?.find(row => row.notificationId === id);
  if (row?.kind !== "notification" || row.actorId !== session.request.scope.actorId) {
    session.notify(inboxMessage("NOTIFICATION_TARGET_UNAVAILABLE"));
    return false;
  }
  if (row.readOnlyHistory === true) return false;
  const members = actionMembers(session, row, action);
  const held = heldNotice(session, members);
  if (held !== undefined) {
    session.notify(held);
    return false;
  }
  session.notify(inboxMessage("NOTIFICATION_COMMAND_PENDING"));
  const outcome = await sendActions(session, owner, members, action);
  if (outcome === undefined) return false;
  refreshReplacement(session, owner);
  return ownsInbox(session) && outcome.kind === "confirmed";
}

export async function readAllNotices(session: InboxSession): Promise<void> {
  const { request: { client, scope }, live } = session;
  if (!usableInbox(session) || scope.readOnlyReason !== undefined || client.notificationCollection === undefined) return;
  const owner = live.current.binding;
  if (heldAttempt(session) !== undefined) {
    session.notify(inboxMessage("NOTIFICATION_COMMAND_PENDING"));
    return;
  }
  let target: NotificationCollectionTarget;
  try {
    target = await client.notificationCollection("read");
  } catch {
    if (ownsInbox(session)) session.notify(inboxMessage("NOTIFICATION_SOURCE_UNAVAILABLE"));
    return;
  }
  if (!usableInbox(session) || heldAttempt(session) !== undefined || target.actorId !== scope.actorId) return;
  const command = notificationCommand(session, owner, "notification-read-all", target);
  session.notify(inboxMessage("NOTIFICATION_COMMAND_PENDING"));
  await executeNotification(session, owner, command, outcome => publishAction(session, owner, "read", outcome));
}

export interface NoticeNavigation {
  readonly navigate: (target: NotificationDestination, opened: () => void, refused: (message: string) => void, attempt: Pick<NoticeNavigation, "current" | "ignored">) => void;
  readonly current: () => boolean;
  readonly ignored: () => void;
  readonly opened: () => void;
  readonly refused: (message: string) => void;
}

function openTarget(session: InboxSession, item: NotificationItem, target: NotificationTarget, { navigate, opened, refused, current, ignored }: NoticeNavigation): void {
  if (!current()) {
    ignored();
    return;
  }
  const row = session.live.current.rows?.find(row => row.notificationId === item.id);
  if (row !== undefined && target.kind === "refused" && (target.reason === "run-unavailable" || target.reason === "failure-unavailable")) {
    session.markGone(item.id);
    ignored();
    return;
  }
  if (row === undefined || target.kind !== "refused" && target.kind !== "archive" && !notificationTargetMatches(row, target)) {
    refused(inboxMessage("NOTIFICATION_TARGET_UNAVAILABLE"));
    return;
  }

  navigate(target, () => {
    if (!current()) {
      ignored();
      return;
    }
    opened();
    if (row.kind === "notification" && !item.read) void controlNotice(session, item.id, "read");
  }, refused, { current, ignored });
}

function currentNotice(session: InboxSession, item: NotificationItem): boolean {
  if (!usableInbox(session)) return false;
  const { binding, cleared } = session.live.current;
  const store = binding.authority.dayState.rows;
  const list = store.notificationList(session.request.scope.actorId);
  if (list?.unavailable !== false || store.notificationStatus()?.unavailable !== false) return false;
  const row = shownRows(list.rows ?? [], cleared).find(candidate => candidate.notificationId === item.id);
  return row !== undefined && row.kind !== "backfill-gap" && noticeTargetKey(row) === item.targetKey;
}

export function openNotice(session: InboxSession, item: NotificationItem, navigation: NoticeNavigation): void {
  const current = () => navigation.current() && currentNotice(session, item);
  if (!current()) {
    navigation.ignored();
    return;
  }
  void session.request.client.notificationTarget(item.id).then(target => openTarget(session, item, target, { ...navigation, current }))
    .catch(() => {
      if (current()) navigation.refused(inboxMessage("NOTIFICATION_TARGET_UNAVAILABLE"));
      else navigation.ignored();
    });
}
