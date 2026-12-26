import { z } from "zod";
import { ActorIdSchema, IsoInstantSchema, LocalDateSchema, FingerprintSchema, ProjectionCursorSchema, RunIdSchema } from "../../rules/identity/ids.js";
import { DashboardWireVersionSchema, ProjectionGenerationSchema, RowRevisionSchema, WireErrorSchema } from "./primitives.js";
import { DashboardDayWireSchema, QueueSurfaceWireSchema } from "./projection.js";
import { NotificationWireSchema, type NotificationWire } from "./notification-wire.js";
import { NativeRunEventWireSchema, NotePageSchema, NoteWireSchema, RunDetailSectionResponseSchema, RunDetailWireSchema } from "./run-detail.js";
import { NotificationObservationStatusSchema } from "../notifications/notifications.js";
import { NotificationTargetSchema, type NotificationTarget } from "../notifications/notification-target.js";
import { EditableSettingsWireSchema } from "./settings-editor.js";
import { NotificationPublicationDispositionSchema } from "../notifications/notification-vocabulary.js";

export const QueueDayCountsSchema = z.strictObject({
  monthCounts: DashboardDayWireSchema.shape.monthCounts,
  workflowCounts: DashboardDayWireSchema.shape.workflowCounts,
  statusCounts: DashboardDayWireSchema.shape.statusCounts,
});

const QueueReplacementPatchSchema = z.strictObject({
  operation: z.literal("replace-queue-surface"),
  target: z.strictObject({ runId: RunIdSchema, rowRevision: RowRevisionSchema }),
  replacement: QueueSurfaceWireSchema,
  counts: QueueDayCountsSchema.optional(),
}).superRefine((patch, context) => {
  if (patch.target.runId !== patch.replacement.runId || patch.target.rowRevision !== patch.replacement.rowRevision) {
    context.addIssue({ code: "custom", path: ["replacement"], message: "queue replacement identity and revision must match its target" });
  }
});
const QueueRemovalPatchSchema = z.strictObject({
  operation: z.enum(["remove-queue-surface", "tombstone-queue-surface"]),
  target: z.strictObject({ runId: RunIdSchema, rowRevision: RowRevisionSchema }),
  reason: z.string().min(1),
});
const QueueRevisionPatchSchema = z.strictObject({
  operation: z.literal("advance-queue-revision"),
  target: z.strictObject({ runId: RunIdSchema, rowRevision: RowRevisionSchema }),
  updatedAt: IsoInstantSchema,
});
export const DashboardDayPatchSchema = z.union([QueueReplacementPatchSchema, QueueRemovalPatchSchema, QueueRevisionPatchSchema]);

const HelloEnvelopeSchema = z.strictObject({
  type: z.literal("hello"),
  wireVersion: DashboardWireVersionSchema,
  descriptorHash: FingerprintSchema,
  projectionGeneration: ProjectionGenerationSchema,
  cursor: ProjectionCursorSchema,
});
const ResetRequiredEnvelopeSchema = z.strictObject({
  type: z.literal("reset-required"),
  reason: z.enum(["cursor-expired", "generation-changed", "descriptor-changed"]),
  cursor: ProjectionCursorSchema,
});
const HealthEnvelopeSchema = z.strictObject({
  type: z.literal("health"),
  state: z.enum(["live", "reconnecting", "degraded"]),
});

export const PanelLogsSchema = z.strictObject({
  runId: RunIdSchema,
  dryRunPreview: NotePageSchema.shape.dryRunPreview,
  rows: NotePageSchema.shape.rows.unwrap(),
  nextCursor: NotePageSchema.shape.nextCursor,
}).superRefine((page, context) => {
  const notes = page.rows.flatMap(row => row.kind === "note" ? [row.note] : []);
  if (notes.some(note => note.runId !== page.runId)) context.addIssue({ code: "custom", path: ["rows"], message: "note run identities must match page" });
  if (new Set(notes.map(note => note.noteId)).size !== notes.length) context.addIssue({ code: "custom", path: ["rows"], message: "note ids must be unique" });
  if (new Set(page.rows.map(row => row.sequence)).size !== page.rows.length) context.addIssue({ code: "custom", path: ["rows"], message: "log row sequences must be unique" });
});

export const RunPanelSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("available"),
    detail: RunDetailWireSchema,
    logs: PanelLogsSchema,
    logsPosition: z.number().int().nonnegative().optional(),
    sections: z.array(RunDetailSectionResponseSchema),
  }).superRefine((panel, context) => {
    if (panel.logs.runId !== panel.detail.runId) context.addIssue({ code: "custom", path: ["logs"], message: "run panel logs must belong to its run" });
    if (panel.logs.nextCursor.state !== "absent") context.addIssue({ code: "custom", path: ["logs"], message: "run panel logs carry every page" });
  }),
  z.strictObject({ state: z.literal("refused"), error: WireErrorSchema }),
]);
export type RunPanel = z.infer<typeof RunPanelSchema>;

const RunNotesEnvelopeSchema = z.strictObject({
  type: z.literal("run-notes"),
  runId: RunIdSchema,
  projectionGeneration: ProjectionGenerationSchema,
  notes: z.array(NoteWireSchema.omit({ screenshot: true }).extend({ native: NativeRunEventWireSchema })).min(1).max(50),
}).superRefine(({ runId, notes }, context) => {
  if (notes.some(note => note.runId !== runId || note.native.runId !== runId || note.operatorAction?.kind === "screenshot")
    || new Set(notes.map(note => note.native.order)).size !== notes.length) {
    context.addIssue({ code: "custom", path: ["notes"], message: "committed notes must have distinct positions and belong to the open run" });
  }
});
export type RunNotesEnvelope = z.infer<typeof RunNotesEnvelopeSchema>;

const ReadSchema = <Value extends z.ZodType>(value: Value) => z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("available"), value }),
  z.strictObject({ state: z.literal("unavailable"), error: WireErrorSchema }),
]);

export const ASSISTANT_CHANGED_CHATS_MAX = 20;
const ChangeNumberSchema = z.number().int().nonnegative();
const AssistantChangesSchema = z.strictObject({
  serverId: z.uuid(),
  change: ChangeNumberSchema,
  chats: z.array(z.strictObject({ id: z.uuid(), change: ChangeNumberSchema })).max(ASSISTANT_CHANGED_CHATS_MAX),
});
export type AssistantChanges = z.infer<typeof AssistantChangesSchema>;

export const StreamRowSchema = z.discriminatedUnion("model", [
  z.strictObject({ model: z.literal("run-panel"), key: RunIdSchema, value: RunPanelSchema }).superRefine((row, context) => {
    if (row.value.state === "available" && row.value.detail.runId !== row.key) context.addIssue({ code: "custom", path: ["value"], message: "run panel must belong to its key" });
  }),
  z.strictObject({ model: z.literal("notification-status"), key: ActorIdSchema, value: ReadSchema(NotificationObservationStatusSchema) }),
  z.strictObject({ model: z.literal("notification-list"), key: ActorIdSchema, value: ReadSchema(z.array(NotificationWireSchema)) }).superRefine((row, context) => {
    if (row.value.state !== "available") return;
    const ids = new Set<string>();
    for (const notice of row.value.value) {
      if (notice.actorId !== row.key || ids.has(notice.notificationId)) {
        context.addIssue({ code: "custom", path: ["value"], message: "notification list must hold distinct rows for its actor" });
        return;
      }
      ids.add(notice.notificationId);
    }
  }),
  z.strictObject({ model: z.literal("settings"), key: z.literal("editable"), value: ReadSchema(EditableSettingsWireSchema) }),
  z.strictObject({ model: z.literal("assistant"), key: z.literal("chats"), value: ReadSchema(AssistantChangesSchema) }),
]);
export type StreamRow = z.infer<typeof StreamRowSchema>;

const TimelinePositionSchema = z.number().int().nonnegative();

const SnapshotEnvelopeSchema = z.strictObject({
  type: z.literal("snapshot"), topic: z.literal("dashboard-day"), cursor: ProjectionCursorSchema,
  position: TimelinePositionSchema, payload: DashboardDayWireSchema,
  monthCountsPending: z.literal(true).optional(),
  rows: z.array(StreamRowSchema),
}).superRefine((snapshot, context) => {
  if (snapshot.monthCountsPending === true && snapshot.payload.monthCounts.length !== 0) {
    context.addIssue({ code: "custom", path: ["payload", "monthCounts"], message: "pending month counts must be empty" });
  }
});
const ChangeEnvelopeSchema = z.strictObject({
  type: z.literal("change"),
  topic: z.literal("dashboard-day"),
  cursor: ProjectionCursorSchema,
  after: ProjectionCursorSchema,
  position: TimelinePositionSchema,
  day: DashboardDayPatchSchema.optional(),
  logsThrough: z.strictObject({ runId: RunIdSchema, position: TimelinePositionSchema }).optional(),
  monthCountResult: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("available"), value: DashboardDayWireSchema.shape.monthCounts }),
    z.strictObject({ state: z.literal("unavailable"), code: z.literal("DASHBOARD_READ_FAILED") }),
  ]).optional(),
  rows: z.array(StreamRowSchema),
});

export const NotificationPublicationWireSchema = z.strictObject({
  sourceId: FingerprintSchema,
  actorId: ActorIdSchema,
  durable: NotificationPublicationDispositionSchema.exclude(["existing"]),
  notification: NotificationWireSchema,
}).superRefine((publication, context) => {
  if (publication.actorId !== publication.notification.actorId) context.addIssue({ code: "custom", path: ["actorId"], message: "notification publication actor must match its row" });
});
export type NotificationPublicationWire = z.infer<typeof NotificationPublicationWireSchema>;

const NotificationPublicationEnvelopeSchema = z.strictObject({
  type: z.literal("notification-publication"),
  cursor: ProjectionCursorSchema,
  day: LocalDateSchema,
  descriptorHash: FingerprintSchema,
  projectionGeneration: ProjectionGenerationSchema,
  publication: NotificationPublicationWireSchema,
  listed: NotificationWireSchema,
  target: NotificationTargetSchema,
}).superRefine((envelope, context) => {
  const { notificationId, actorId } = envelope.publication.notification;
  const listed = envelope.listed;
  const holds = listed.notificationId === notificationId
    || (listed.kind === "notification" && listed.group?.members.some(member => member.notificationId === notificationId) === true);
  if (!holds || listed.actorId !== actorId) context.addIssue({ code: "custom", path: ["listed"], message: "a publication's listed row must hold its notification" });
});

export type NotificationArrival = Readonly<{ publication: NotificationPublicationWire; listed: NotificationWire; target: NotificationTarget }>;

export const DashboardStreamEnvelopeSchema = z.union([
  HelloEnvelopeSchema,
  NotificationPublicationEnvelopeSchema,
  RunNotesEnvelopeSchema,
  SnapshotEnvelopeSchema,
  ChangeEnvelopeSchema,
  ResetRequiredEnvelopeSchema,
  HealthEnvelopeSchema,
]);

export type DashboardStreamEnvelope = z.infer<typeof DashboardStreamEnvelopeSchema>;
