import type { AssistantM1ConversationWire, AssistantTurnOperation } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_UNKNOWN_NOTICE } from './assistant-model.js';

export class AssistantTurnDeliveryUnknown extends Error { constructor() { super(ASSISTANT_UNKNOWN_NOTICE); } }

export function readbackSettled(operation: AssistantTurnOperation, readback: AssistantM1ConversationWire): boolean {
  const id = operation.operation === 'enqueue' ? operation.request.messageId : operation.messageId;
  const saved = readback.messages.find(row => row.id === id);
  const queued = readback.turnQueue?.items.find(row => row.messageId === id);
  switch (operation.operation) {
    case 'enqueue': return saved !== undefined || queued !== undefined;
    case 'edit': return queued?.message === operation.message;
    case 'steer': return saved !== undefined || readback.turnQueue?.steerId === id;
    case 'stop': return saved?.code === 'ASSISTANT_CANCELLED';
    case 'remove': return saved === undefined && queued === undefined;
  }
}

export async function readBackChange(operation: AssistantTurnOperation, reading: Promise<AssistantM1ConversationWire | undefined>): Promise<void> {
  const readback = await reading.catch(() => { throw new AssistantTurnDeliveryUnknown(); });
  if (readback === undefined || !readbackSettled(operation, readback)) throw new AssistantTurnDeliveryUnknown();
}
