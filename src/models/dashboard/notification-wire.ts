import { z } from "zod";
import { shortFailureText } from "../failures/error-catalog.js";
import { NotificationRecordSchema, NotificationTriggerSchema, NotificationChannelSchema, NotificationReadStateSchema } from "../notifications/notifications.js";
import { NotificationTriggerEventSchema, StorageHealthConcernSchema, projectNotificationTrigger } from "../../rules/notifications/notification-triggers.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import {
  ActorIdSchema,
  CommandIdSchema,
  FailureIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  NotificationIdSchema,
  PositiveIntSchema,
  RunIdSchema,
} from "../../rules/identity/ids.js";
import { RowRevisionSchema } from "./primitives.js";
export const NotificationSeveritySchema = z.enum(["info", "warning", "error"]);

/** Durable notification row → wire: severity orders by what the operator must DO, and `snoozed` wins the state only while the snooze is still in force. */
export function notificationWireOf(
  record: z.infer<typeof NotificationRecordSchema>,
  nowMs: number,
  context?: NotificationDisplayContext,
  sourceEvent?: z.infer<typeof NotificationSourceEventWireSchema>,
  readOnlyHistory?: true,
  standing?: true,
): z.infer<typeof NotificationWireSchema> {
  const history = readOnlyHistory === true ? { readOnlyHistory } : {};
  if (record.trigger === "backfill-gap") {
    return NotificationWireSchema.parse({
      ...history,
      kind: "backfill-gap",
      notificationId: record.notificationId,
      actorId: record.actorId,
      channel: record.channel,
      count: record.count,
      publicationId: sha256Hex(`notification-publication:${record.notificationId}:${String(record.count)}:${record.lastSeenAt}`),
      severity: "error",
      title: notificationTitle(record.trigger),
      state: "pinned",
      occurredAt: record.lastSeenAt,
      sourceEvent: sourceEvent ?? { state: "unavailable" },
    });
  }
  const readState = readOnlyHistory === true ? "read" : record.status;
  const snoozed = readOnlyHistory !== true && record.snooze.state === "snoozed" && Date.parse(record.snooze.until) > nowMs;
  if (record.trigger === "command") {
    const link = record.links[0];
    if (link?.kind !== "recovery" && link?.kind !== "command-result" && link?.kind !== "bulk-result") {
      throw new Error("command notice requires a command link");
    }
    return NotificationWireSchema.parse({
      ...history,
      kind: "command",
      notificationId: record.notificationId,
      actorId: record.actorId,
      channel: "ping",
      count: record.count,
      publicationId: sha256Hex(`notification-publication:${record.notificationId}:${String(record.count)}:${record.lastSeenAt}`),
      severity: link.kind === "recovery" ? "error" : "warning",
      title: record.title,
      summary: record.summary,
      readState,
      state: snoozed ? "snoozed" : readState,
      ...(snoozed && record.snooze.state === "snoozed" ? { snoozedUntil: record.snooze.until } : {}),
      occurredAt: record.lastSeenAt,
      revision: record.version,
      context: context ?? { state: "unavailable" },
      sourceEvent: sourceEvent ?? { state: "unavailable" },
      priority: readState === "unread" && !snoozed,
      link,
      ...(standing === true && readOnlyHistory !== true ? { standing } : {}),
    });
  }
  const severity = record.trigger === "failed" || record.trigger === "write-parked"
    ? "error"
    : record.trigger === "verified-done"
      ? "info"
      : "warning";
  const link = record.links[0];
  return NotificationWireSchema.parse({
    ...history,
    kind: "notification",
    notificationId: record.notificationId,
    actorId: record.actorId,
    severity,
    title: notificationTitle(record.trigger),
    summary: record.trigger === "failed" ? shortFailureText(record.summary) : record.summary,
    channel: record.channel,
    count: record.count,
    trigger: record.trigger,
    readState,
    publicationId: sha256Hex(`notification-publication:${record.notificationId}:${String(record.count)}:${record.lastSeenAt}`),
    state: snoozed ? "snoozed" : readState,
    ...(snoozed && record.snooze.state === "snoozed" ? { snoozedUntil: record.snooze.until } : {}),
    occurredAt: record.lastSeenAt,
    revision: record.version,
    context: context ?? { state: "unavailable" },
    sourceEvent: sourceEvent ?? { state: "unavailable" },
    ...(link === undefined ? {} : { link: link.kind === "storage" ? { kind: "storage" } : link }),
    ...(standing === true && readOnlyHistory !== true ? { standing } : {}),
  });
}

/** Compose public text from closed trigger codes, never private diagnostic prose. */
export function notificationTitle(trigger: z.infer<typeof NotificationTriggerSchema>): string {
  const titles: Record<typeof trigger, string> = { failed: "Run failed", "gate-waiting": "Run waiting", "write-parked": "Write parked", repeating: "Repeating failure", storage: "Storage needs attention", "verified-done": "Verified completion", "backfill-gap": "Notification history is incomplete", command: "Command needs attention" };
  return titles[trigger];
}
const NotificationLinkWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("run"), runId: RunIdSchema }),
  z.strictObject({ kind: z.literal("failure"), runId: RunIdSchema, failureId: FailureIdSchema }),
  z.strictObject({ kind: z.literal("storage") }),
]);
export const NotificationDisplayContextSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("storage"), concern: StorageHealthConcernSchema }),
  z.strictObject({ state: z.literal("available"), workflow: z.string().min(1), subject: z.string().min(1) }),
  z.strictObject({ state: z.literal("workflow-only"), workflow: z.string().min(1) }),
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({ state: z.literal("not-applicable") }),
]);
export type NotificationDisplayContext = z.infer<typeof NotificationDisplayContextSchema>;

const NotificationSourceEventWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("available"), kind: z.enum(NotificationTriggerEventSchema.options.map(option => option.shape.kind.value) as [string, ...string[]]) }),
  z.strictObject({ state: z.literal("unavailable") }),
]);

export function notificationSourceEventOf(record: z.infer<typeof NotificationRecordSchema>, source?: {
  actorId: string; notificationId: string; adopted: boolean; event: unknown;
}): z.infer<typeof NotificationSourceEventWireSchema> {
  if (source === undefined) return { state: "unavailable" };
  if (source.adopted || source.actorId !== record.actorId || source.notificationId !== record.notificationId) throw new Error("NOTIFICATION_PUBLICATION_OWNER_MISMATCH");
  const event = NotificationTriggerEventSchema.parse(source.event);
  const projection = projectNotificationTrigger(event);
  if (projection.trigger !== record.trigger || projection.dedupeFingerprint !== record.dedupeFingerprint) throw new Error("NOTIFICATION_PUBLICATION_ROW_MISMATCH");
  return { state: "available", kind: event.kind };
}

const StorageNotificationGroupSchema = z.strictObject({
  concern: StorageHealthConcernSchema,
  members: z.array(z.strictObject({ notificationId: NotificationIdSchema, revision: RowRevisionSchema })).min(2),
});

const StandardNotificationWireSchema = z.strictObject({
  group: StorageNotificationGroupSchema.optional(),
  kind: z.literal("notification"),
  readOnlyHistory: z.literal(true).optional(),
  channel: NotificationChannelSchema,
  count: PositiveIntSchema,
  publicationId: FingerprintSchema,
  trigger: NotificationTriggerSchema.exclude(["backfill-gap", "command"]),
  readState: NotificationReadStateSchema,
  notificationId: NotificationIdSchema,
  actorId: ActorIdSchema,
  severity: NotificationSeveritySchema,
  title: z.string().min(1),
  summary: z.string().min(1).max(1_000).optional(),
  state: z.enum(["unread", "read", "snoozed"]),
  snoozedUntil: IsoInstantSchema.optional(),
  occurredAt: IsoInstantSchema,
  revision: RowRevisionSchema,
  context: NotificationDisplayContextSchema,
  sourceEvent: NotificationSourceEventWireSchema.optional(),
  link: NotificationLinkWireSchema.optional(),
  /** Still waiting on the operator, so it cannot be cleared until handled. */
  standing: z.literal(true).optional(),
});

/** A stored command notice: Priority while unread and not snoozed; recovery is an error, a refused command or incomplete batch a warning. */
const CommandNotificationWireSchema = z.strictObject({
  kind: z.literal("command"),
  readOnlyHistory: z.literal(true).optional(),
  channel: z.literal("ping"),
  count: PositiveIntSchema,
  publicationId: FingerprintSchema,
  readState: NotificationReadStateSchema,
  notificationId: NotificationIdSchema,
  actorId: ActorIdSchema,
  severity: NotificationSeveritySchema.exclude(["info"]),
  title: z.string().min(1),
  summary: z.string().min(1).max(1_000),
  state: z.enum(["unread", "read", "snoozed"]),
  snoozedUntil: IsoInstantSchema.optional(),
  occurredAt: IsoInstantSchema,
  revision: RowRevisionSchema,
  context: NotificationDisplayContextSchema,
  sourceEvent: NotificationSourceEventWireSchema.optional(),
  priority: z.boolean(),
  link: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("recovery"), commandId: CommandIdSchema }),
    z.strictObject({ kind: z.literal("command-result"), commandId: CommandIdSchema }),
    z.strictObject({ kind: z.literal("bulk-result"), bulkCommandId: CommandIdSchema }),
  ]),
  /** A recovery whose command is still unsettled, so it cannot be cleared yet. */
  standing: z.literal(true).optional(),
});

const BackfillGapNotificationWireSchema = z.strictObject({
  kind: z.literal("backfill-gap"),
  readOnlyHistory: z.literal(true).optional(),
  channel: z.literal("ping"),
  count: z.literal(1),
  publicationId: FingerprintSchema,
  notificationId: NotificationIdSchema,
  actorId: ActorIdSchema,
  severity: z.literal("error"),
  title: z.literal("Notification history is incomplete"),
  state: z.literal("pinned"),
  occurredAt: IsoInstantSchema,
  sourceEvent: NotificationSourceEventWireSchema.optional(),
});

export const NotificationWireSchema = z.discriminatedUnion("kind", [
  StandardNotificationWireSchema,
  CommandNotificationWireSchema,
  BackfillGapNotificationWireSchema,
]).superRefine((row, context) => {
  if (row.kind === "notification" && row.group !== undefined) {
    if (row.trigger !== "storage" || row.context.state !== "storage" || row.context.concern !== row.group.concern
      || row.sourceEvent?.state !== "available" || row.sourceEvent.kind !== "storage-degraded"
      || !row.group.members.some(member => member.notificationId === row.notificationId && member.revision === row.revision)) {
      context.addIssue({ code: "custom", path: ["group"], message: "storage group requires proven concern and exact representative membership" });
    }
    requireUnique(row.group.members.map(member => member.notificationId), "group.members", context);
  }
  if (row.kind !== "backfill-gap" && (row.state === "snoozed") !== (row.snoozedUntil !== undefined)) {
    context.addIssue({ code: "custom", path: ["snoozedUntil"], message: "snoozed state requires its server expiry hint" });
  }
});

function requireUnique(values: readonly string[], path: string, context: z.RefinementCtx): void {
  if (new Set(values).size !== values.length) {
    context.addIssue({ code: "custom", path: [path], message: `${path} identities must be unique` });
  }
}

export type NotificationWire = z.infer<typeof NotificationWireSchema>;

/** Each durable notification a listed row stands for, with its revision: a storage group stands for its members. */
function memberRevisions(row: NotificationWire): ReadonlyMap<string, number> {
  if (row.kind === "notification" && row.group !== undefined) return new Map(row.group.members.map(member => [member.notificationId, member.revision]));
  return new Map([[row.notificationId, row.kind === "backfill-gap" ? 0 : row.revision]]);
}

/** Whether a listed row is ahead of the held rows: newer for one of its notifications, or holding one they lack, and older for none. */
export function listedAhead(rows: readonly NotificationWire[], listed: NotificationWire, requireOverlap = false): boolean {
  const held = new Map(rows.flatMap(row => [...memberRevisions(row)]));
  const entries = [...memberRevisions(listed)];
  return (!requireOverlap || entries.some(([id]) => held.has(id)))
    && entries.some(([id, revision]) => (held.get(id) ?? -1) < revision)
    && entries.every(([id, revision]) => (held.get(id) ?? -1) <= revision);
}

/** Puts a listed row in place of every held row it stands for, when it is ahead of them; otherwise the held rows stand. */
export function upsertListedRow(rows: readonly NotificationWire[], listed: NotificationWire): readonly NotificationWire[] {
  const incoming = memberRevisions(listed);
  const covered = rows.filter(row => [...memberRevisions(row).keys()].some(id => incoming.has(id)));
  if (!listedAhead(covered, listed)) return rows;
  return [...rows.filter(row => !covered.includes(row)), listed];
}
