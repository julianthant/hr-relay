import { z } from "zod";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import {
  CommandIdSchema,
  ErrorCodeSchema,
  FailureFingerprintSchema,
  FailureIdSchema,
  FingerprintSchema,
  GateIdSchema,
  IsoInstantSchema,
  PositiveIntSchema,
  ProjectionCursorSchema,
  RunIdSchema,
  WorkflowIdSchema,
  WriteIntentIdSchema,
} from "../identity/ids.js";
import { eventIdentity, projectEvent } from "./notification-content.js";
import { NotificationRecordSchema, NotificationTriggerSchema, type NotificationPark, type NotificationStandingSources } from "../../models/notifications/notifications.js";
import type { RunLifecycle } from "../../models/run/record.js";
import { sha256Hex } from "../validation/sha256.js";
export const StorageHealthStateSchema = z.enum(["degraded", "failed"]);

export const StorageHealthConcernSchema = z.enum([
  "disk-space",
  "wal-growth",
  "backup",
  "outbox-stalled",
  "lease-stalled",
]);
export const BackfillGapTriggerEventSchema = z.strictObject({
  kind: z.literal("backfill-gap"),
  detector: z.literal("server-resume"),
  reason: z.enum(["cursor-expired", "snapshot-boundary"]),
  topic: z.literal("dashboard-day"),
  requestedCursor: ProjectionCursorSchema,
  currentCursor: ProjectionCursorSchema,
  projectionGeneration: PositiveIntSchema,
}).superRefine((gap, context) => {
  const requested = Number(gap.requestedCursor.slice(3));
  const current = Number(gap.currentCursor.slice(3));
  if (requested >= current) {
    context.addIssue({
      code: "custom",
      path: ["requestedCursor"],
      message: "a backfill gap requires a historical requested cursor before the current cursor",
    });
  }
});

export const NotificationTriggerEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("run-failed"),
    runId: RunIdSchema,
    workflowId: WorkflowIdSchema,
    failureId: FailureIdSchema,
    failureFingerprint: FailureFingerprintSchema,
    code: ErrorCodeSchema,
  }),
  z.strictObject({
    kind: z.literal("subject-mismatch"),
    runId: RunIdSchema,
    workflowId: WorkflowIdSchema,
    failureId: FailureIdSchema,
    failureFingerprint: FailureFingerprintSchema,
  }),
  z.strictObject({
    kind: z.literal("gate-opened"),
    runId: RunIdSchema,
    workflowId: WorkflowIdSchema,
    gateId: GateIdSchema,
  }),
  z.strictObject({
    kind: z.literal("write-parked"),
    runId: RunIdSchema,
    workflowId: WorkflowIdSchema,
    writeIntentId: WriteIntentIdSchema,
  }),
  z.strictObject({
    kind: z.literal("repeating-failure"),
    runId: RunIdSchema,
    workflowId: WorkflowIdSchema,
    failureId: FailureIdSchema,
    failureFingerprint: FailureFingerprintSchema,
    occurrences: PositiveIntSchema,
    threshold: PositiveIntSchema,
  }),
  z.strictObject({
    kind: z.literal("storage-degraded"),
    concern: StorageHealthConcernSchema,
    state: StorageHealthStateSchema,
    diagnosticFingerprint: FingerprintSchema,
  }),
  z.strictObject({
    kind: z.literal("verified-done"),
    runId: RunIdSchema,
    workflowId: WorkflowIdSchema,
  }),
  z.strictObject({
    kind: z.literal("operator-confirmed"),
    runId: RunIdSchema,
    workflowId: WorkflowIdSchema,
  }),
  BackfillGapTriggerEventSchema,
  z.strictObject({ kind: z.literal("command-refused"), commandId: CommandIdSchema, outcome: z.enum(["rejected", "conflict"]) }),
  z.strictObject({ kind: z.literal("command-unknown"), commandId: CommandIdSchema }),
  z.strictObject({ kind: z.literal("bulk-incomplete"), bulkCommandId: CommandIdSchema, summary: z.string().min(1).max(1_000).optional() }),
]);
export type NotificationTriggerEvent = z.infer<typeof NotificationTriggerEventSchema>;

export const NotificationProjectionSchema = z.strictObject({
  trigger: NotificationTriggerSchema,
  channel: NotificationRecordSchema.shape.channel,
  dedupeFingerprint: FingerprintSchema,
  title: NotificationRecordSchema.shape.title,
  summary: NotificationRecordSchema.shape.summary,
  links: NotificationRecordSchema.shape.links,
});
type NotificationProjection = z.infer<typeof NotificationProjectionSchema>;

export function deriveNotificationDedupeFingerprint(input: unknown): string {
  const event = NotificationTriggerEventSchema.parse(input);
  const identity = eventIdentity(event);
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:notification-dedupe:v1\0${canonicalJsonStringify(identity)}`,
  ));
}

export function projectNotificationTrigger(input: unknown): NotificationProjection {
  const event = NotificationTriggerEventSchema.parse(input);
  const projection = projectEvent(event);
  return NotificationProjectionSchema.parse({
    ...projection,
    dedupeFingerprint: deriveNotificationDedupeFingerprint(event),
  });
}

export const NotificationDeliverabilitySchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("deliverable") }),
  z.strictObject({ state: z.literal("suppressed-snoozed"), until: IsoInstantSchema }),
]);
type NotificationDeliverability = z.infer<typeof NotificationDeliverabilitySchema>;

export function notificationDeliverability(recordInput: unknown, nowInput: unknown): NotificationDeliverability {
  const record = NotificationRecordSchema.parse(recordInput);
  const now = Date.parse(IsoInstantSchema.parse(nowInput));
  if (!Number.isFinite(now)) throw new Error("notification deliverability requires a real instant");
  if (record.snooze.state === "snoozed" && Date.parse(record.snooze.until) > now) {
    return NotificationDeliverabilitySchema.parse({ state: "suppressed-snoozed", until: record.snooze.until });
  }
  return NotificationDeliverabilitySchema.parse({ state: "deliverable" });
}

function lifecyclePark(lifecycle: RunLifecycle): NotificationPark | undefined {
  return lifecycle.state === "parked-gate" ? { trigger: "gate-waiting", id: lifecycle.gateId }
    : lifecycle.state === "parked-write" ? { trigger: "write-parked", id: lifecycle.writeIntentId } : undefined;
}

function publicationPark(source: { event: unknown } | undefined): NotificationPark | undefined {
  const event = source === undefined ? undefined : NotificationTriggerEventSchema.parse(source.event);
  return event?.kind === "gate-opened" ? { trigger: "gate-waiting", id: event.gateId }
    : event?.kind === "write-parked" ? { trigger: "write-parked", id: event.writeIntentId } : undefined;
}

export function notificationStandingSources(repositories: {
  runs: { get(runId: string): { lifecycle: RunLifecycle } | undefined };
  notificationPublications: { latest(notificationId: string): { event: unknown; occurredAt: string } | undefined };
  notificationHealth: { get(concern: string): { active: boolean; observedAt: string } | undefined };
  commands: { readForNotice(commandId: string): { result?: unknown } | undefined };
}): NotificationStandingSources {
  return {
    runPark: runId => { const run = repositories.runs.get(runId); return run === undefined ? undefined : lifecyclePark(run.lifecycle); },
    noticePark: notificationId => publicationPark(repositories.notificationPublications.latest(notificationId)),
    storageConcern: notificationId => {
      const source = repositories.notificationPublications.latest(notificationId);
      if (source === undefined) return;
      const event = NotificationTriggerEventSchema.parse(source.event);
      if (event.kind !== "storage-degraded") return;
      const health = repositories.notificationHealth.get(event.concern);
      if (health === undefined || Date.parse(health.observedAt) < Date.parse(source.occurredAt)) return;
      return event.concern;
    },
    concernActive: concern => repositories.notificationHealth.get(concern)?.active,
    commandSettled: commandId => { const read = repositories.commands.readForNotice(commandId); return read === undefined ? undefined : read.result !== undefined; },
  };
}
