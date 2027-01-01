import { z } from "zod";
import { NotificationRecordSchema, NotificationTriggerSchema } from "../notifications/notifications.js";
import { NotificationTriggerEventSchema, StorageHealthConcernSchema, projectNotificationTrigger } from "../../rules/notifications/notification-triggers.js";
import {
  ActorIdSchema, CommandIdSchema, FailureIdSchema, FingerprintSchema, IsoInstantSchema,
  NotificationIdSchema, PositiveIntSchema, RunIdSchema,
} from "../../rules/identity/ids.js";
import { RowRevisionSchema } from "./primitives.js";
import {
  NotificationChannelSchema, NotificationReadStateSchema, NotificationSeveritySchema,
  NotificationWireStateSchema,
} from "../notifications/notification-vocabulary.js";
import { NotificationDisplayContextSchema } from "./notification-display-context.js";

const NotificationLinkWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("run"), runId: RunIdSchema }),
  z.strictObject({ kind: z.literal("failure"), runId: RunIdSchema, failureId: FailureIdSchema }),
  z.strictObject({ kind: z.literal("storage") }),
]);

export const NotificationSourceEventWireSchema = z.discriminatedUnion("state", [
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
  state: NotificationWireStateSchema,
  snoozedUntil: IsoInstantSchema.optional(),
  occurredAt: IsoInstantSchema,
  revision: RowRevisionSchema,
  context: NotificationDisplayContextSchema,
  sourceEvent: NotificationSourceEventWireSchema.optional(),
  link: NotificationLinkWireSchema.optional(),
  personKey: z.string().regex(/^(?:eid|email):[0-9a-f]{64}$/u).optional(),

  standing: z.literal(true).optional(),
});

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
  state: NotificationWireStateSchema,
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
