import type { AssistantM1ConversationWire, AssistantTurnOperation } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_FAILURES } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_UNKNOWN_NOTICE } from './assistant-model.js';
import { restoredState } from './assistant-transcript-model.js';
import { announceEdit, announceMissingSource, publish, withChain, type Binding, type ControllerContext } from './assistant-controller-state.js';

type Enqueue = Extract<AssistantTurnOperation, { operation: 'enqueue' }>;
type ApprovalMode = NonNullable<Enqueue['request']['approvalMode']>;
type Change = (operation: AssistantTurnOperation) => Promise<void>;

class AssistantTurnDeliveryUnknown extends Error {
  constructor() { super(ASSISTANT_UNKNOWN_NOTICE); }
}

const progressOf = ({ chain, sessions, crossCheck }: AssistantM1ConversationWire) => JSON.stringify([chain, sessions, crossCheck]);

function queueViewChanged(last: AssistantM1ConversationWire | undefined, view: AssistantM1ConversationWire): boolean {
  return last?.revision !== view.revision || last.turnQueue?.revision !== view.turnQueue?.revision || progressOf(last) !== progressOf(view);
}

function restoreQueueView(ctx: ControllerContext, view: AssistantM1ConversationWire): void {
  const restored = restoredState(view);
  if (restored === undefined) return;
  const { draft, turn } = ctx.state;
  publish(ctx, { ...restored, messages: withChain(restored.messages, view), draft, turn });
}

function settleReplies(pending: Set<string>, view: AssistantM1ConversationWire, conversationId: string, owner: Binding): void {
  for (const { payload } of view.messages) {
    const record = payload.recording;
    if (record.kind !== 'reply' || !pending.delete(record.acceptedMessageId)) continue;
    if (record.navigation !== undefined) owner.onNavigation?.(record.navigation, conversationId);
    const edit = payload.parts.find(part => 'editId' in part && part.editId !== undefined);
    if (edit && 'editId' in edit) announceEdit(owner, edit.editId);
  }
}

function settleRefusals(pending: Set<string>, view: AssistantM1ConversationWire, owner: Binding): void {
  for (const { id, code, delivery } of view.messages) {
    if (delivery !== 'refused' && delivery !== 'delivery-unknown') continue;
    if (pending.delete(id) && code === 'ASSISTANT_VALUE_NEEDS_SOURCE') announceMissingSource(owner);
  }
}

function readbackSettled(operation: AssistantTurnOperation, readback: AssistantM1ConversationWire): boolean {
  const id = operation.operation === 'enqueue' ? operation.request.messageId : operation.messageId;
  const saved = readback.messages.find(row => row.id === id);
  const queued = readback.turnQueue?.items.find(row => row.messageId === id);
  switch (operation.operation) {
    case 'enqueue': return saved !== undefined || queued !== undefined;
    case 'edit': return queued?.message === operation.message;
    case 'stop': return saved?.code === 'ASSISTANT_CANCELLED';
    case 'remove': return saved === undefined && queued === undefined;
  }
}

async function readBackChange(operation: AssistantTurnOperation, reading: Promise<AssistantM1ConversationWire | undefined>): Promise<void> {
  const readback = await reading.catch(() => { throw new AssistantTurnDeliveryUnknown(); });
  if (readback === undefined || !readbackSettled(operation, readback)) throw new AssistantTurnDeliveryUnknown();
}

function createEnqueue(ctx: ControllerContext, pending: Set<string>, change: Change, servedRevision: () => number | undefined) {
  let unresolved: Enqueue | undefined;
  return async (message: string, approvalMode: ApprovalMode, attachments: string[]): Promise<void> => {
    const { history, conversationId, binding: { subjectRef, screen }, state: { turnQueue } } = ctx;
    if (turnQueue === undefined || history === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
    const previous = unresolved?.request;
    const repeated = previous !== undefined && JSON.stringify([previous.message, previous.approvalMode, previous.subjectRef, previous.attachments ?? []])
      === JSON.stringify([message, approvalMode, subjectRef, attachments]) ? unresolved : undefined;
    const submitted: Enqueue = repeated ?? { operation: 'enqueue', expectedQueueRevision: turnQueue.revision, request: {
      conversationId, expectedRevision: servedRevision() ?? history.revision(), messageId: crypto.randomUUID(), message, approvalMode,
      ...(subjectRef === undefined ? {} : { subjectRef }), ...(screen === undefined ? {} : { screen }), ...(attachments.length === 0 ? {} : { attachments }),
    } };
    const { messageId } = submitted.request;
    const clear = () => {
      unresolved = undefined;
      pending.delete(messageId);
    };
    unresolved = submitted;
    if (repeated === undefined) pending.add(messageId);
    try {
      await change(submitted);
      unresolved = undefined;
    } catch (error) {
      if (!(error instanceof AssistantTurnDeliveryUnknown)) clear();
      throw error;
    }
  };
}

export function createTurnQueue(ctx: ControllerContext) {
  const { client, history } = ctx;
  const pending = new Set<string>();
  let shown: AssistantM1ConversationWire | undefined;
  async function refreshQueue(signal: AbortSignal, owner = ctx.binding): Promise<AssistantM1ConversationWire | undefined> {
    if (ctx.retired || client.assistantConversation === undefined || history?.observe === undefined) return undefined;
    const view = await client.assistantConversation(ctx.conversationId, signal);
    if (ctx.retired || signal.aborted || owner !== ctx.binding || view.turnQueue === undefined || !history.observe(view)) return undefined;
    if (ctx.outstanding !== undefined) return view;
    if (queueViewChanged(shown, view)) {
      restoreQueueView(ctx, view);
      shown = view;
    }
    settleReplies(pending, view, ctx.conversationId, owner);
    settleRefusals(pending, view, owner);
    return view;
  }
  async function change(operation: AssistantTurnOperation): Promise<void> {
    if (ctx.retired || client.assistantChangeTurn === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
    const owner = ctx.binding;
    const { signal } = new AbortController();
    let result;
    try {
      result = await client.assistantChangeTurn(operation, signal);
    } catch {
      return readBackChange(operation, refreshQueue(signal, owner));
    }
    await Promise.allSettled([refreshQueue(signal, owner)]);
    if (result.state === 'refused') throw new Error(ASSISTANT_FAILURES[result.code]);
  }
  const target = (messageId: string) => ({ conversationId: ctx.conversationId, messageId });
  const revised = (messageId: string) => ({ ...target(messageId), expectedQueueRevision: ctx.state.turnQueue?.revision ?? 0 });
  return {
    refreshQueue,
    enqueue: createEnqueue(ctx, pending, change, () => shown?.revision),
    editQueued: (messageId: string, message: string) => change({ ...revised(messageId), operation: 'edit', message }),
    removeQueued: (messageId: string) => change({ ...revised(messageId), operation: 'remove' }).then(() => { pending.delete(messageId); }),
    stopTurn: (messageId: string) => change({ ...target(messageId), operation: 'stop' }),
  };
}
