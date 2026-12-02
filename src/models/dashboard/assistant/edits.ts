import { z } from "zod";
import { FingerprintSchema, IsoInstantSchema, PositiveIntSchema } from "../../../rules/identity/ids.js";
import { ASSISTANT_ATTACHMENTS_PER_SEND, AssistantAttachmentNameSchema } from "./attachments.js";
import { DisplayText, FailureCode } from "./shared.js";

export const AssistantRequestSchema = z.strictObject({
  conversationId: z.uuid(), expectedRevision: z.number().int().positive(), messageId: z.uuid(),
  message: z.string().min(1).max(4000), subjectRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u).optional(),
  /** Staged attachment IDs in send order; the server record supplies every name, type and size. */
  attachments: z.array(z.uuid()).min(1).max(ASSISTANT_ATTACHMENTS_PER_SEND).refine(ids => new Set(ids).size === ids.length).optional(),
});
export type AssistantRequest = z.infer<typeof AssistantRequestSchema>;

export const AssistantDeliverySchema = z.enum(["sending", "answered", "refused", "delivery-unknown", "settled"]);
export const AssistantMessageKindSchema = z.enum(["turn", "answer", "proposal", "decision", "inert"]);

/** The served chat list and the open proposals waiting on the operator. */
export const AssistantStoredMessageSchema = z.strictObject({
  id: z.uuid(), ordinal: z.number().int().min(1), role: z.enum(["operator", "assistant"]), kind: AssistantMessageKindSchema,
  text: DisplayText, delivery: AssistantDeliverySchema, code: FailureCode.nullable(), actionId: z.uuid().nullable(),
  attachments: z.array(z.strictObject({ id: z.uuid(), name: AssistantAttachmentNameSchema })).max(ASSISTANT_ATTACHMENTS_PER_SEND),
});
export type AssistantStoredMessage = z.infer<typeof AssistantStoredMessageSchema>;

export const AssistantAcceptedTurnSchema = z.strictObject({
  conversationId: z.uuid(), messageId: z.uuid(), ordinal: PositiveIntSchema, acceptedRevision: PositiveIntSchema, acceptedAt: IsoInstantSchema,
  profileId: z.uuid(), epoch: PositiveIntSchema,
  proposalAnswer: z.strictObject({ proposalId: z.uuid(), proposalRevision: PositiveIntSchema, renderedMessageId: z.uuid(), renderedDigest: FingerprintSchema }).nullable(),
});
export type AssistantAcceptedTurn = z.infer<typeof AssistantAcceptedTurnSchema>;

/** `full-access` lets a session start a supported dry run without typed yes; live saves always ask. */
export const AssistantApprovalModeSchema = z.enum(["ask", "full-access"]);
export type AssistantApprovalMode = z.infer<typeof AssistantApprovalModeSchema>;
/** The prepared M1 send: the composer's approval pick travels with the message, never through model arguments. */
export const AssistantM1RequestSchema = AssistantRequestSchema.extend({ approvalMode: AssistantApprovalModeSchema.default("ask") });
export type AssistantM1Request = z.input<typeof AssistantM1RequestSchema>;
export const ASSISTANT_TURN_QUEUE_MAX = 8;
const QueueRevision = z.number().int().nonnegative();
const TurnQueueTarget = { conversationId: z.uuid(), messageId: z.uuid() };
export const AssistantTurnOperationSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("enqueue"), request: AssistantM1RequestSchema, expectedQueueRevision: QueueRevision }),
  z.strictObject({ operation: z.literal("edit"), ...TurnQueueTarget, expectedQueueRevision: QueueRevision, message: AssistantM1RequestSchema.shape.message }),
  z.strictObject({ operation: z.literal("remove"), ...TurnQueueTarget, expectedQueueRevision: QueueRevision }),
  z.strictObject({ operation: z.literal("stop"), ...TurnQueueTarget }),
]);
export type AssistantTurnOperation = z.input<typeof AssistantTurnOperationSchema>;
export const AssistantTurnOperationResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("updated") }),
  z.strictObject({ state: z.literal("refused"), code: FailureCode }),
]);
export type AssistantTurnOperationResult = z.infer<typeof AssistantTurnOperationResultSchema>;
const QueuedMessageSchema = z.strictObject({ messageId: z.uuid(), message: AssistantM1RequestSchema.shape.message,
  attachments: AssistantStoredMessageSchema.shape.attachments });
export const AssistantTurnQueueSchema = z.strictObject({ revision: QueueRevision, activeId: z.uuid().nullable(),
  items: z.array(QueuedMessageSchema).max(ASSISTANT_TURN_QUEUE_MAX) });
export type AssistantTurnQueue = z.infer<typeof AssistantTurnQueueSchema>;
