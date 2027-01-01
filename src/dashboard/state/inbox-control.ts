import type { NotificationTarget } from "../../models/notifications/notification-target.js";
import { waitForVisibleOutcome, waitForVisibleRead } from "../lib/visible-read.js";
import type { CommandOutcome } from "../app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { NotificationDestination, NotificationItem } from "../surfaces/notifications/notifications-view-model.js";
import { durableRows, executeNotification, heldAttempt, listedCommand, notificationCommand, publishRead, usableInbox, type InboxSession } from "./inbox-commands.js";
import { inboxMessage, noticeTargetKey, notificationTargetMatches, shownRows } from "./inbox-rows.js";

type RowRevision = Readonly<{ notificationId: string; revision: number }>;

function readMembers({ groups }: InboxSession, id: string): readonly RowRevision[] {
  const group = groups.find(members => members.some(row => row.notificationId === id)) ?? [];
  const opened = group.filter(row => row.notificationId === id), repeats = group.filter(row => row.notificationId !== id && row.readState !== "read");
  return [...opened, ...repeats].flatMap(durableRows).map(([notificationId, revision]) => ({ notificationId, revision }));
}

function heldNotice(session: InboxSession, members: readonly RowRevision[]): string | undefined {
  for (const member of members) {
    const held = heldAttempt(session, new Set([member.notificationId]));
    if (held === undefined) continue;
    return held.outcome !== undefined && "feedback" in held.outcome ? held.outcome.feedback.text : inboxMessage("NOTIFICATION_COMMAND_PENDING");
  }
  return undefined;
}

async function sendReads(session: InboxSession, owner: DashboardCommandBinding, members: readonly RowRevision[]): Promise<CommandOutcome | undefined> {
  let outcome: CommandOutcome | undefined;
  for (const member of members) {
    const command = notificationCommand(session, owner, "notification-read",
      { notificationId: member.notificationId, actorId: session.request.scope.actorId, expectedVersion: member.revision });
    outcome = await executeNotification(session, owner, command, settled => {
      publishRead(session, owner, settled);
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

async function readNotice(session: InboxSession, id: string): Promise<void> {
  if (!usableInbox(session) || session.live.current.binding.scope.readOnlyReason !== undefined) return;
  const owner = session.live.current.binding;
  const row = session.groups.flat().find(row => row.notificationId === id);
  if (row === undefined || row.actorId !== session.request.scope.actorId) {
    session.notify(inboxMessage("NOTIFICATION_TARGET_UNAVAILABLE"));
    return;
  }
  if (row.readOnlyHistory === true) return;
  const members = readMembers(session, id);
  const held = heldNotice(session, members);
  if (held !== undefined) {
    session.notify(held);
    return;
  }
  session.notify(inboxMessage("NOTIFICATION_COMMAND_PENDING"));
  const outcome = await sendReads(session, owner, members);
  if (outcome !== undefined) refreshReplacement(session, owner);
}

export async function readAllNotices(session: InboxSession): Promise<void> {
  if (!usableInbox(session) || session.request.scope.readOnlyReason !== undefined) return;
  const owner = session.live.current.binding;
  if (heldAttempt(session) !== undefined) {
    session.notify(inboxMessage("NOTIFICATION_COMMAND_PENDING"));
    return;
  }
  const entries = session.groups.flat().filter(row => row.readState !== "read" && row.readOnlyHistory !== true).flatMap(durableRows);
  if (entries.length === 0) return;
  session.notify(inboxMessage("NOTIFICATION_COMMAND_PENDING"));
  await executeNotification(session, owner, listedCommand(session, owner, "notification-read-listed", entries), outcome => {
    publishRead(session, owner, outcome);
    if (outcome.kind === "conflict") session.refresh();
  });
}

export type NoticeAttempt = Readonly<{ current: () => boolean; ignored: () => void; signal: AbortSignal }>;

export interface NoticeNavigation extends NoticeAttempt {
  readonly navigate: (target: NotificationDestination, opened: () => void, refused: (message: string) => void, attempt: NoticeAttempt) => void;
  readonly opened: () => void;
  readonly refused: (message: string) => void;
}

function openTarget(session: InboxSession, item: NotificationItem, target: NotificationTarget, { navigate, opened, refused, current, ignored, signal }: NoticeNavigation): void {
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
    if (row.kind !== "backfill-gap" && !item.read) void readNotice(session, item.id);
  }, refused, { current, ignored, signal });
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
  const { signal } = navigation;
  const resolve = async () => {
    await waitForVisibleRead(signal);
    if (!current()) return navigation.ignored();
    const target = await session.request.client.notificationTarget(item.id, signal);
    await waitForVisibleRead(signal);
    openTarget(session, item, target, { ...navigation, current });
  };
  void resolve().catch(async () => {
    await waitForVisibleOutcome(signal);
    if (current() && !signal.aborted) navigation.refused(inboxMessage("NOTIFICATION_TARGET_UNAVAILABLE"));
    else navigation.ignored();
  });
}
