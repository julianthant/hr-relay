import type { RefObject } from "react";
import { NotificationWireSchema, upsertListedRow, type NotificationWire } from "../../models/dashboard/notification-wire.js";
import { NotificationCommandReceiptSchema, NotificationCommandRequestSchema } from "../../rules/commands/commands.js";
import { verifyShellCommandEffect } from "../app/commands/command-dispatch.js";
import type { CommandExecutionScope, CommandOutcome } from "../app/commands/command-executor.js";
import { attemptUnresolved } from "../app/commands/command-outcome.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import type { NotificationControl } from "../surfaces/notifications/notifications-view-model.js";
import { inboxMessage, type ListedRow } from "./inbox-rows.js";
import type { RunModes } from "./notice-events.js";

export type InboxAction = NotificationControl | "snooze" | "unsnooze";
export type ClearedRows = ReadonlyMap<string, number>;
type ClearEntry = readonly [string, number];
type RowGroup = readonly ListedRow[];

export interface InboxRequest {
  readonly client: DashboardClient;
  readonly enabled: boolean;
  readonly scope: CommandExecutionScope;
  readonly stream: object;
}

export interface InboxLive {
  readonly request: InboxRequest;
  readonly binding: DashboardCommandBinding;
  readonly usable: boolean;
  readonly clearsNow: boolean;
  readonly rows: readonly NotificationWire[] | undefined;
  readonly cleared: ClearedRows | undefined;
}

export interface InboxSession {
  readonly request: InboxRequest;
  readonly live: RefObject<InboxLive>;
  readonly groups: readonly RowGroup[];
  readonly modes: RunModes;
  readonly refresh: () => void;
  readonly notify: (text: string) => void;
  readonly overlay: (rows: readonly NotificationWire[]) => void;
  readonly setCleared: (cleared: ClearedRows) => void;
  readonly markGone: (id: string) => void;
}

export const ownsInbox = ({ live, request }: Pick<InboxSession, "live" | "request">): boolean => live.current.request === request;

export function usableInbox(session: InboxSession): boolean {
  return session.request.enabled && ownsInbox(session) && session.live.current.usable;
}

function receiptRow(row: ListedRow, action: InboxAction, revision: number, snoozeUntil: string | undefined): NotificationWire {
  const readState = action === "read" || action === "unread" ? action : row.readState;
  const snoozedUntil = action === "snooze" ? snoozeUntil : action === "unsnooze" ? undefined : row.snoozedUntil;
  return NotificationWireSchema.parse({ ...row, revision, readState, snoozedUntil,
    state: snoozedUntil === undefined ? readState : "snoozed",
    ...(row.kind === "command" ? { priority: readState === "unread" && snoozedUntil === undefined } : {}) });
}

function overlayReceipt(session: InboxSession, evidence: unknown, action: InboxAction): void {
  const { live, overlay } = session;
  const receipt = NotificationCommandReceiptSchema.parse(evidence);
  const revisions = new Map(receipt.changes.map(change => [change.notificationId, change.revision]));
  const changed = (live.current.rows ?? []).flatMap(row => {
    if (row.kind === "backfill-gap" || row.readOnlyHistory === true || row.actorId !== receipt.actorId
      || row.kind === "notification" && row.group !== undefined) return [];
    const revision = revisions.get(row.notificationId);
    return revision === undefined || revision !== row.revision + 1 ? [] : [receiptRow(row, action, revision, receipt.snoozedUntil)];
  });
  if (changed.length === 0) return;
  live.current = { ...live.current, rows: changed.reduce(upsertListedRow, live.current.rows ?? []) };
  overlay(changed);
}

function applyCleared({ live, setCleared }: InboxSession, cleared: ClearedRows): void {
  live.current = { ...live.current, cleared };
  setCleared(cleared);
}

function hide(session: InboxSession, entries: readonly ClearEntry[]): void {
  applyCleared(session, new Map([...(session.live.current.cleared ?? []), ...entries]));
}

function unhide(session: InboxSession, entries: readonly ClearEntry[]): void {
  const ids = new Set(entries.map(([id]) => id));
  applyCleared(session, new Map([...(session.live.current.cleared ?? [])].filter(([id]) => !ids.has(id))));
}

export function heldAttempt({ live, request }: InboxSession, ids?: ReadonlySet<string>) {
  return live.current.binding.executor.retainedAttempts().find(attempt => {
    if ("targets" in attempt.request || attempt.request.family !== "notification") return false;
    const { target } = attempt.request;
    if (target.actorId !== request.scope.actorId || !attemptUnresolved(attempt)) return false;
    return ids === undefined || ("members" in target ? target.members.some(entry => ids.has(entry.notificationId)) : ids.has(target.notificationId));
  });
}

export function notificationCommand({ request }: InboxSession, owner: DashboardCommandBinding, type: string, target: object) {
  return NotificationCommandRequestSchema.parse({ commandId: crypto.randomUUID(), requestedAt: owner.authority.now(), requestedBy: request.scope.actorId,
    source: "dashboard", family: "notification", type, target });
}

export function executeNotification(
  session: InboxSession,
  owner: DashboardCommandBinding,
  command: ReturnType<typeof notificationCommand>,
  publish: (outcome: CommandOutcome) => void,
): Promise<CommandOutcome> {
  return owner.executor.execute(command, { scope: owner.scope,
    readback: (request, reply) => verifyShellCommandEffect(session.request.client, owner.authority.day, request, reply),
    publish: outcome => { if (ownsInbox(session)) publish(outcome); } });
}

export function publishAction(session: InboxSession, owner: DashboardCommandBinding, action: InboxAction, outcome: CommandOutcome): void {
  if (outcome.kind === "confirmed") {
    overlayReceipt(session, outcome.readback, action);
    session.notify("");
    return;
  }
  session.notify(outcome.feedback.text);
  owner.feedback(outcome);
}

async function sendClear(session: InboxSession, entries: readonly ClearEntry[]): Promise<boolean> {
  const owner = session.live.current.binding;
  hide(session, entries);
  const members = [...new Map(entries)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([notificationId, expectedVersion]) => ({ notificationId, expectedVersion }));
  const command = notificationCommand(session, owner, "notification-clear", { actorId: session.request.scope.actorId, members, matchingCount: members.length });
  const outcome = await executeNotification(session, owner, command, outcome => {
    if (outcome.kind === "confirmed") {
      hide(session, NotificationCommandReceiptSchema.parse(outcome.readback).changes.map(change => [change.notificationId, change.revision]));
      return;
    }
    owner.feedback(outcome);
    if (outcome.kind === "conflict") session.refresh();
  });
  if (outcome.kind === "confirmed") return ownsInbox(session);
  if (ownsInbox(session)) unhide(session, entries);
  return false;
}

const durableRows = (row: ListedRow): readonly ClearEntry[] => row.kind === "notification" && row.group !== undefined
  ? row.group.members.map(member => [member.notificationId, member.revision] as const) : [[row.notificationId, row.revision] as const];
const clearable = (row: ListedRow) => row.readOnlyHistory !== true && !(row.kind === "command" && row.standing === true);
const sweepable = (row: ListedRow) => clearable(row) && row.standing !== true;

function clearEntries({ live }: InboxSession, groups: readonly RowGroup[]): readonly ClearEntry[] {
  return groups.flatMap(group => group.flatMap(durableRows)).filter(([id, revision]) => (live.current.cleared?.get(id) ?? -1) < revision);
}

export async function clearNotice(session: InboxSession, ids: readonly string[]): Promise<boolean> {
  if (!ownsInbox(session) || !session.live.current.clearsNow) return false;
  const groups = session.groups.filter(members => members.some(row => ids.includes(row.notificationId)));
  const rows = groups.flat();
  if (rows.length === 0) {
    session.notify(inboxMessage("NOTIFICATION_TARGET_UNAVAILABLE"));
    return false;
  }
  if (!rows.every(clearable)) return false;
  if (heldAttempt(session, new Set(rows.flatMap(durableRows).map(([memberId]) => memberId))) !== undefined) {
    session.notify(inboxMessage("NOTIFICATION_COMMAND_PENDING"));
    return false;
  }
  const entries = clearEntries(session, groups);
  return entries.length > 0 && sendClear(session, entries);
}

export async function clearAllNotices(session: InboxSession, show: "all" | "unread"): Promise<void> {
  if (!ownsInbox(session) || !session.live.current.clearsNow) return;
  if (heldAttempt(session) !== undefined) {
    session.notify(inboxMessage("NOTIFICATION_COMMAND_PENDING"));
    return;
  }
  const entries = clearEntries(
session, session.groups.filter(group => group.every(sweepable) && (show === "all" || group.some(row => row.readState === "unread"))));
  if (entries.length > 0) await sendClear(session, entries);
}
