import type { z } from "zod";
import { shortFailureText } from "../failures/error-catalog.js";
import type { NotificationRecordSchema, NotificationTriggerSchema } from "../notifications/notifications.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import type { NotificationDisplayContext } from "./notification-display-context.js";
import { type NotificationSourceEventWireSchema, NotificationWireSchema, type NotificationWire } from "./notification-row.js";

export { NotificationDisplayContextSchema, type NotificationDisplayContext } from "./notification-display-context.js";

type NotificationWireOptions = {
  context?: NotificationDisplayContext;
  sourceEvent?: z.infer<typeof NotificationSourceEventWireSchema>;
  readOnlyHistory?: true;
  standing?: true;
  personKey?: string | undefined;
};

export function notificationWireOf(
  record: z.infer<typeof NotificationRecordSchema>,
  nowMs: number,
  { context, sourceEvent, readOnlyHistory, standing, personKey }: NotificationWireOptions = {},
): z.infer<typeof NotificationWireSchema> {
  const publication = notificationPublication(record, readOnlyHistory, sourceEvent);
  if (record.trigger === "backfill-gap") {
    return NotificationWireSchema.parse({
      ...publication,
      kind: "backfill-gap",
      channel: record.channel,
      severity: "error",
      title: notificationTitle(record.trigger),
      state: "pinned",
    });
  }
  const details = { ...publication, ...notificationDetails(record, { nowMs, context, readOnlyHistory, standing }) };
  if (record.trigger === "command") {
    const link = record.links[0];
    if (link?.kind !== "recovery" && link?.kind !== "command-result" && link?.kind !== "bulk-result") {
      throw new Error("command notice requires a command link");
    }
    return NotificationWireSchema.parse({
      ...details,
      kind: "command",
      channel: "ping",
      severity: link.kind === "recovery" ? "error" : "warning",
      title: record.title,
      summary: record.summary,
      priority: details.state === "unread",
      link,
    });
  }
  const link = record.links[0];
  return NotificationWireSchema.parse({
    ...details,
    kind: "notification",
    severity: notificationSeverity(record.trigger),
    title: notificationTitle(record.trigger),
    summary: record.trigger === "failed" ? shortFailureText(record.summary) : record.summary,
    channel: record.channel,
    trigger: record.trigger,
    ...(personKey === undefined ? {} : { personKey }),
    ...(link === undefined ? {} : { link: link.kind === "storage" ? { kind: "storage" } : link }),
  });
}

export function notificationTitle(trigger: z.infer<typeof NotificationTriggerSchema>): string {
  const titles: Record<typeof trigger, string> = {
    "operator-confirmed": "Write confirmed by the operator",
    failed: "Run failed", "gate-waiting": "Run waiting", "write-parked": "Write parked",
    repeating: "Repeating failure", storage: "Storage needs attention", "verified-done": "Verified completion",
    "backfill-gap": "Notification history is incomplete", command: "Command needs attention" };
  return titles[trigger];
}

function notificationSeverity(trigger: z.infer<typeof NotificationTriggerSchema>) {
  return trigger === "failed" || trigger === "write-parked"
    ? "error"
    : trigger === "verified-done" || trigger === "operator-confirmed"
      ? "info"
      : "warning";
}

function notificationPublication(
  record: z.infer<typeof NotificationRecordSchema>,
  readOnlyHistory: true | undefined,
  sourceEvent: z.infer<typeof NotificationSourceEventWireSchema> | undefined,
) {
  const history = readOnlyHistory === true ? { readOnlyHistory } : {};
  return {
    ...history,
    notificationId: record.notificationId,
    actorId: record.actorId,
    count: record.count,
    publicationId: sha256Hex(`notification-publication:${record.notificationId}:${String(record.count)}:${record.lastSeenAt}`),
    occurredAt: record.lastSeenAt,
    sourceEvent: sourceEvent ?? { state: "unavailable" as const },
  };
}

function notificationDetails(
  record: z.infer<typeof NotificationRecordSchema>,
  { nowMs, context, readOnlyHistory, standing }: {
    nowMs: number;
    context: NotificationDisplayContext | undefined;
    readOnlyHistory: true | undefined;
    standing: true | undefined;
  },
) {
  const readState = readOnlyHistory === true ? "read" : record.status;
  const snoozed = readOnlyHistory !== true && record.snooze.state === "snoozed" && Date.parse(record.snooze.until) > nowMs;
  return {
    readState,
    state: snoozed ? "snoozed" as const : readState,
    ...(snoozed && record.snooze.state === "snoozed" ? { snoozedUntil: record.snooze.until } : {}),
    revision: record.version,
    context: context ?? { state: "unavailable" as const },
    ...(standing === true && readOnlyHistory !== true ? { standing } : {}),
  };
}

function memberRevisions(row: NotificationWire): ReadonlyMap<string, number> {
  if (row.kind === "notification" && row.group !== undefined) return new Map(row.group.members.map(member => [member.notificationId, member.revision]));
  return new Map([[row.notificationId, row.kind === "backfill-gap" ? 0 : row.revision]]);
}

export function listedAhead(rows: readonly NotificationWire[], listed: NotificationWire, requireOverlap = false): boolean {
  const held = new Map(rows.flatMap(row => [...memberRevisions(row)]));
  const entries = [...memberRevisions(listed)];
  return (!requireOverlap || entries.some(([id]) => held.has(id)))
    && entries.some(([id, revision]) => (held.get(id) ?? -1) < revision)
    && entries.every(([id, revision]) => (held.get(id) ?? -1) <= revision);
}

export function upsertListedRow(rows: readonly NotificationWire[], listed: NotificationWire): readonly NotificationWire[] {
  const incoming = memberRevisions(listed);
  const covered = rows.filter(row => [...memberRevisions(row).keys()].some(id => incoming.has(id)));
  if (!listedAhead(covered, listed)) return rows;
  return [...rows.filter(row => !covered.includes(row)), listed];
}

export { notificationSourceEventOf, NotificationWireSchema, type NotificationWire } from "./notification-row.js";
