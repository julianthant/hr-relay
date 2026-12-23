import { z } from "zod";
import { FingerprintSchema, IsoInstantSchema, PositiveIntSchema } from "../../../rules/identity/ids.js";
import { ASSISTANT_ATTACHMENTS_PER_SEND, AssistantAttachmentNameSchema } from "./attachments.js";
import { DisplayText, FailureCode } from "./vocabulary.js";
import { AssistantMessageRoleSchema } from "../primitives.js";

const AssistantScreenSchema = z.enum(["run-checks", "run-logs", "queue", "spreadsheets", "explorer", "analytics"]);
export type AssistantScreen = z.infer<typeof AssistantScreenSchema>;

export const AssistantRequestSchema = z.strictObject({
  conversationId: z.uuid(), expectedRevision: z.number().int().positive(), messageId: z.uuid(),
  screen: AssistantScreenSchema.optional(),
  message: z.string().min(1).max(4000), subjectRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u).optional(),
  attachments: z.array(z.uuid()).min(1).max(ASSISTANT_ATTACHMENTS_PER_SEND).refine(ids => new Set(ids).size === ids.length).optional(),
});

export const AssistantDeliverySchema = z.enum(["sending", "answered", "refused", "delivery-unknown", "settled"]);
export const AssistantMessageKindSchema = z.enum(["turn", "answer", "proposal", "decision", "inert"]);

export const AssistantStoredMessageSchema = z.strictObject({
  id: z.uuid(), ordinal: z.number().int().min(1), role: AssistantMessageRoleSchema, kind: AssistantMessageKindSchema,
  text: DisplayText, delivery: AssistantDeliverySchema, code: FailureCode.nullable(), actionId: z.uuid().nullable(),
  attachments: z.array(z.strictObject({ id: z.uuid(), name: AssistantAttachmentNameSchema })).max(ASSISTANT_ATTACHMENTS_PER_SEND),
});

export const AssistantAcceptedTurnSchema = z.strictObject({
  conversationId: z.uuid(), messageId: z.uuid(), ordinal: PositiveIntSchema, acceptedRevision: PositiveIntSchema, acceptedAt: IsoInstantSchema,
  profileId: z.uuid(), epoch: PositiveIntSchema,
  proposalAnswer: z.strictObject({ proposalId: z.uuid(), proposalRevision: PositiveIntSchema, renderedMessageId: z.uuid(), renderedDigest: FingerprintSchema }).nullable(),
  attachmentsLeftOut: z.literal(true).optional(),
});
export type AssistantAcceptedTurn = z.infer<typeof AssistantAcceptedTurnSchema>;

export const ASSISTANT_WORKSHEET_ROWS_MAX = 200;
const WorksheetSourceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u);
export const AssistantWorksheetScopeSchema = z.strictObject({
  kind: z.enum(["selected", "filtered", "sheet"]), libraryId: WorksheetSourceId, sheetId: WorksheetSourceId, version: z.number().int().positive(),
  rowIds: z.array(WorksheetSourceId).min(1).max(ASSISTANT_WORKSHEET_ROWS_MAX).refine(ids => new Set(ids).size === ids.length),
});
export type AssistantWorksheetScope = z.infer<typeof AssistantWorksheetScopeSchema>;

export const AssistantApprovalModeSchema = z.enum(["ask", "full-access"]);
export type AssistantApprovalMode = z.infer<typeof AssistantApprovalModeSchema>;
export const AssistantM1RequestSchema = AssistantRequestSchema.extend({ approvalMode: AssistantApprovalModeSchema.default("ask"),
  worksheet: AssistantWorksheetScopeSchema.optional(), attachmentsLeftOut: z.literal(true).optional() });
export type AssistantM1Request = z.input<typeof AssistantM1RequestSchema>;
export const ASSISTANT_TURN_QUEUE_MAX = 8;
const QueueRevision = z.number().int().nonnegative();
const TurnQueueTarget = { conversationId: z.uuid(), messageId: z.uuid() };
const SavedTurnOperationSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("enqueue"), request: AssistantM1RequestSchema, expectedQueueRevision: QueueRevision }),
  z.strictObject({ operation: z.literal("edit"), ...TurnQueueTarget, expectedQueueRevision: QueueRevision, message: AssistantM1RequestSchema.shape.message }),
  z.strictObject({ operation: z.literal("remove"), ...TurnQueueTarget, expectedQueueRevision: QueueRevision }),
  z.strictObject({ operation: z.literal("stop"), ...TurnQueueTarget }),
]);
export type AssistantTurnOperation = z.input<typeof SavedTurnOperationSchema>;
export const AssistantTurnOperationSchema = z.discriminatedUnion("operation", [
  SavedTurnOperationSchema,
  z.strictObject({ operation: z.literal("steer"), ...TurnQueueTarget }),
]);
export const AssistantTurnOperationResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("updated") }),
  z.strictObject({ state: z.literal("refused"), code: FailureCode }),
]);
export type AssistantTurnOperationResult = z.infer<typeof AssistantTurnOperationResultSchema>;
const QueuedMessageSchema = z.strictObject({ messageId: z.uuid(), message: AssistantM1RequestSchema.shape.message,
  attachments: AssistantStoredMessageSchema.shape.attachments });
export const AssistantTurnQueueSchema = z.strictObject({ revision: QueueRevision, activeId: z.uuid().nullable(),
  items: z.array(QueuedMessageSchema).max(ASSISTANT_TURN_QUEUE_MAX), steerId: z.uuid().optional() });
export type AssistantTurnQueue = z.infer<typeof AssistantTurnQueueSchema>;
