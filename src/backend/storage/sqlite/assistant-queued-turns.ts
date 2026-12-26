import { z } from "zod";
import { AssistantModelPreferenceSchema } from "../../../models/config/assistant-model-preference.js";
import { ASSISTANT_TURN_QUEUE_MAX, AssistantM1RequestSchema, AssistantTurnQueueSchema, type AssistantTurnOperation } from "../../../models/dashboard/assistant.js";

export const QueuedTurnSchema = z.strictObject({ request: AssistantM1RequestSchema, preference: AssistantModelPreferenceSchema, mayAnswer: z.boolean() });
export const TurnQueuePayloadSchema = z.strictObject({ revision: AssistantTurnQueueSchema.shape.revision, items: z.array(QueuedTurnSchema).max(ASSISTANT_TURN_QUEUE_MAX) });
export type TurnQueuePayload = z.infer<typeof TurnQueuePayloadSchema>;
export type AssistantQueuedTurn = z.infer<typeof QueuedTurnSchema>;
export type QueueOperation = Exclude<AssistantTurnOperation, { operation: "stop" | "steer" }>;
type QueueChange = Exclude<QueueOperation, { operation: "enqueue" }>;

export function queueTarget(operation: QueueOperation): Readonly<{ id: string; messageId: string }> {
  return operation.operation === "enqueue"
    ? { id: operation.request.conversationId, messageId: operation.request.messageId }
    : { id: operation.conversationId, messageId: operation.messageId };
}

export function queuedRequest(input: Extract<QueueOperation, { operation: "enqueue" }>["request"]): AssistantQueuedTurn["request"] {
  const { subjectRef, attachments, ...request } = AssistantM1RequestSchema.parse(input);
  return { ...request, ...(subjectRef === undefined ? {} : { subjectRef }), ...(attachments === undefined ? {} : { attachments }) };
}

export const hasQueuedAttachment = ({ request }: AssistantQueuedTurn) => Boolean(request.attachments?.length || request.attachmentsLeftOut);

export function changeQueuedTurn(items: AssistantQueuedTurn[], index: number, operation: QueueChange): void {
  if (operation.operation === "remove") {
    items.splice(index, 1);
    return;
  }
  const item = items[index];
  items[index] = { ...item, mayAnswer: false, request: { ...item.request, message: operation.message } };
}

export function withoutFullAccess(queue: TurnQueuePayload): TurnQueuePayload {
  return { ...queue, items: queue.items.map(item => ({ ...item, request: { ...item.request, approvalMode: "ask" } })) };
}
