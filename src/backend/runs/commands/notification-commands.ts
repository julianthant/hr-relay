import { type NotificationCollectionOperation, notificationMatchesCollection, notificationStanding, type NotificationRecord } from "../../../models/notifications/notifications.js";
import { notificationStandingSources } from "../../../rules/notifications/notification-triggers.js";
import { NotificationCommandReceiptSchema, type CommandRequest } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { TargetReference, VersionChange } from "../lifecycle/run-fan-out.js";
import { applied, type CommandApplication } from "./command-application.js";
import { reject } from "./command-refusal.js";

type NotificationCommand = Extract<CommandRequest, { family: "notification" }>;

const snoozeEnd = (now: string) => new Date(Date.parse(now) + 3_600_000).toISOString();

export function notificationCommandReceipt(request: NotificationCommand, versions: readonly VersionChange[], completedAt: string) {
  return NotificationCommandReceiptSchema.parse({
    actorId: request.target.actorId,
    changes: versions.map(({ target, after }) => ({ notificationId: target.notificationId, revision: after })),
    ...(request.type === "notification-snooze" || request.type === "notification-snooze-all"
      ? { snoozedUntil: snoozeEnd(completedAt) } : {}),
  });
}

export function executeNotification(
  repositories: AuthorityRepositories,
  request: NotificationCommand,
  now: string,
): CommandApplication {
  if (request.target.actorId !== request.requestedBy) {
    reject(request, "invalid-state", "notification target actor does not match the admitted command actor");
  }
  if (request.type === "notification-clear" || request.type === "notification-read-listed") return changeListedNotifications(repositories, request, now);
  if ("members" in request.target) {
    const operation: NotificationCollectionOperation = request.type === "notification-read-all" ? "read" : request.type === "notification-unread-all" ? "unread"
      : request.type === "notification-snooze-all" ? "snooze" : "unsnooze";
    const observed = repositories.notifications.collection(request.target.actorId, operation);
    if (canonicalJsonStringify(observed) !== canonicalJsonStringify(request.target)) reject(request, "invalid-state", "notification collection changed; reload the inbox");
    const rows = repositories.notifications.listByActor(request.target.actorId).filter(row => notificationMatchesCollection(row, operation));
    const changes = rows.map(row => applyNotificationState(repositories, row, operation, now));
    return applied(request, changes.map(change => change.target), changes.map(change => change.version));
  }
  return updateNotification(repositories, request, request.target, now);
}

type ListedCommand = Extract<NotificationCommand, { type: "notification-clear" | "notification-read-listed" }>;

function listedNotifications(repositories: AuthorityRepositories, request: ListedCommand): readonly NotificationRecord[] {
  return request.target.members.map(member => {
    const current = repositories.notifications.get(member.notificationId);
    if (current === undefined) reject(request, "target-not-found", `notification ${member.notificationId} does not exist`);
    if (current.actorId !== request.target.actorId) reject(request, "invalid-state", `notification ${member.notificationId} belongs to another person`);
    if (current.trigger === "backfill-gap") reject(request, "policy-refused", "a pinned backfill gap cannot be cleared or marked read");
    if (current.clearedAt !== undefined || current.version !== member.expectedVersion) {
      reject(request, "invalid-state", `notification ${member.notificationId} changed; reload the inbox`);
    }
    return current;
  });
}

function assertClearable(repositories: AuthorityRepositories, request: ListedCommand, rows: readonly NotificationRecord[]): void {
  const sources = notificationStandingSources(repositories);
  for (const current of rows) {
    if (current.trigger === "storage" && sources.storageConcern(current.notificationId) === undefined
      && repositories.notificationPublications.latest(current.notificationId) !== undefined) {
      reject(request, "policy-refused", "the latest storage warning is awaiting a health observation");
    }
    if (current.trigger === "command" && notificationStanding(current, sources)) reject(request, "policy-refused", "the result of this command is still unknown; check it before clearing this notice");
  }
}

function changeListedNotifications(repositories: AuthorityRepositories, request: ListedCommand, now: string) {
  const rows = listedNotifications(repositories, request), clears = request.type === "notification-clear";
  if (clears) assertClearable(repositories, request, rows);
  const changes = rows.map(row => applyNotificationState(repositories, row, clears ? "clear" : "read", now));
  return applied(request, changes.map(change => change.target), changes.map(change => change.version));
}

function updateNotification(repositories: AuthorityRepositories, request: NotificationCommand,
  target: Extract<NotificationCommand["target"], { notificationId: string }>, now: string) {
  const current = repositories.notifications.get(target.notificationId);
  if (current === undefined) {
    reject(request, "target-not-found", `notification ${target.notificationId} does not exist`);
  }
  if (current.actorId !== target.actorId) {
    reject(
      request,
      "invalid-state",
      `notification ${target.notificationId} belongs to ${current.actorId}, not ${target.actorId}`,
    );
  }
  if (current.trigger === "backfill-gap") {
    reject(
      request,
      "policy-refused",
      "a pinned backfill gap cannot be marked read, marked unread, or snoozed; resnapshot and reconcile the affected work",
    );
  }
  if (current.clearedAt !== undefined) {
    reject(request, "invalid-state", `notification ${target.notificationId} is already cleared; reload the inbox`);
  }
  if (current.version !== target.expectedVersion) {
    reject(
      request,
      "invalid-state",
      `notification ${target.notificationId} moved to version ${String(current.version)} `
      + `(you loaded ${String(target.expectedVersion)}); reload the inbox`,
    );
  }
  const operation: NotificationCollectionOperation = request.type === "notification-read" ? "read" : request.type === "notification-unread" ? "unread"
    : request.type === "notification-snooze" ? "snooze" : "unsnooze";
  const change = applyNotificationState(repositories, current, operation, now);
  return applied(request, [change.target], [change.version]);
}

function applyNotificationState(repositories: AuthorityRepositories, current: NotificationRecord, operation: NotificationCollectionOperation | "clear", now: string) {
  const updated = repositories.notifications.updateState({ notificationId: current.notificationId, expectedVersion: current.version,
    status: operation === "read" ? "read" : operation === "unread" ? "unread" : current.status,
    snooze: operation === "snooze" ? { state: "snoozed", until: snoozeEnd(now) }
      : operation === "unsnooze" ? { state: "not-snoozed" } : current.snooze,
    ...(operation === "clear" ? { clearedAt: now } : {}), updatedAt: now });
  const target: TargetReference = { family: "notification", notificationId: current.notificationId };
  return { target, version: { target, before: current.version, after: updated.version } };
}
