import type { AssistantM1ConversationWire, AssistantTurnOperation } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_FAILURES } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_UNKNOWN_NOTICE } from './assistant-model.js';
import { restoredState } from './assistant-transcript-model.js';
import { chainMessage, publish, type AssistantControllerHistory, type Binding, type ControllerContext, type Enqueue } from './assistant-controller-state.js';

class AssistantTurnDeliveryUnknown extends Error {
  constructor() { super(ASSISTANT_UNKNOWN_NOTICE); }
}

function queueViewChanged(last: AssistantM1ConversationWire | undefined, view: AssistantM1ConversationWire): boolean {
  return last?.revision !== view.revision || last.turnQueue?.revision !== view.turnQueue?.revision
    || JSON.stringify([last.chain, last.sessions, last.crossCheck]) !== JSON.stringify([view.chain, view.sessions, view.crossCheck]);
}

function restoreQueueView(ctx: ControllerContext, view: AssistantM1ConversationWire): void {
  if (!queueViewChanged(ctx.lastQueueView, view)) return;
  const restored = restoredState(view);
  if (restored !== undefined) {
    const chain = view.chain;
    const messages = chain === undefined ? restored.messages : [...restored.messages, chainMessage(chain)];
    publish(ctx, { ...restored, messages, draft: ctx.state.draft, turn: ctx.state.turn });
  }
  ctx.lastQueueView = view;
}

function settleReplies(ctx: ControllerContext, view: AssistantM1ConversationWire, owner: Binding): void {
  for (const message of view.messages) {
    const record = message.payload.recording;
    if (record.kind !== 'reply' || !ctx.pendingNavigation.delete(record.acceptedMessageId)) continue;
    if (record.navigation !== undefined) owner.onNavigation?.(record.navigation, ctx.conversationId);
    const edit = message.payload.parts.find(part => 'editId' in part && part.editId !== undefined);
    if (edit && 'editId' in edit && edit.editId !== undefined) owner.toast?.({ tone: 'success', title: 'Edit applied', key: edit.editId });
  }
}

function settleRefusals(ctx: ControllerContext, view: AssistantM1ConversationWire, owner: Binding): void {
  for (const message of view.messages) if (message.delivery === 'refused' || message.delivery === 'delivery-unknown') {
    if (ctx.pendingNavigation.delete(message.id) && message.code === 'ASSISTANT_VALUE_NEEDS_SOURCE') owner.toast?.({ tone: 'danger', title: 'Value needs a source' });
  }
}

export async function refreshQueue(ctx: ControllerContext, signal: AbortSignal, owner = ctx.binding): Promise<AssistantM1ConversationWire | undefined> {
  const history = ctx.history;
  if (ctx.retired || ctx.client.assistantConversation === undefined || history?.observe === undefined) return undefined;
  const view = await ctx.client.assistantConversation(ctx.conversationId, signal);
  if (ctx.retired || signal.aborted || owner !== ctx.binding || view.turnQueue === undefined || !history.observe(view)) return undefined;
  if (ctx.outstanding !== undefined) return view;
  restoreQueueView(ctx, view);
  settleReplies(ctx, view, owner);
  settleRefusals(ctx, view, owner);
  return view;
}

function readbackSettled(operation: AssistantTurnOperation, readback: AssistantM1ConversationWire): boolean {
  const id = operation.operation === 'enqueue' ? operation.request.messageId : operation.messageId;
  const saved = readback.messages.find(row => row.id === id), queued = readback.turnQueue?.items.find(row => row.messageId === id);
  switch (operation.operation) {
    case 'enqueue': return saved !== undefined || queued !== undefined;
    case 'edit': return queued?.message === operation.message;
    case 'stop': return saved?.code === 'ASSISTANT_CANCELLED';
    case 'remove': return saved === undefined && queued === undefined;
  }
}

async function readBackChange(ctx: ControllerContext, operation: AssistantTurnOperation, signal: AbortSignal, owner: Binding): Promise<void> {
  const readback = await refreshQueue(ctx, signal, owner).catch(() => { throw new AssistantTurnDeliveryUnknown(); });
  if (readback !== undefined && readbackSettled(operation, readback)) return;
  throw new AssistantTurnDeliveryUnknown();
}

export async function changeQueued(ctx: ControllerContext, operation: AssistantTurnOperation): Promise<void> {
  if (ctx.retired || ctx.client.assistantChangeTurn === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
  const owner = ctx.binding, signal = new AbortController().signal;
  let result;
  try { result = await ctx.client.assistantChangeTurn(operation, signal); }
  catch { return readBackChange(ctx, operation, signal, owner); }
  await Promise.allSettled([refreshQueue(ctx, signal, owner)]);
  if (result.state === 'refused') throw new Error(ASSISTANT_FAILURES[result.code]);
}

type EnqueueInput = Readonly<{ prompt: string; approvalMode: NonNullable<Enqueue['request']['approvalMode']>; attachments: string[] }>;

function reusableEnqueue(ctx: ControllerContext, { prompt, approvalMode, attachments }: EnqueueInput): Enqueue | undefined {
  const previous = ctx.unresolvedEnqueue?.request;
  return previous?.message === prompt && previous.approvalMode === approvalMode && previous.subjectRef === ctx.binding.subjectRef
    && JSON.stringify(previous.attachments ?? []) === JSON.stringify(attachments) ? ctx.unresolvedEnqueue : undefined;
}

function newEnqueue(ctx: ControllerContext, queueRevision: number, history: AssistantControllerHistory, { prompt, approvalMode, attachments }: EnqueueInput): Enqueue {
  const { subjectRef } = ctx.binding;
  return { operation: 'enqueue', expectedQueueRevision: queueRevision, request: {
    conversationId: ctx.conversationId, expectedRevision: ctx.lastQueueView?.revision ?? history.revision(), messageId: crypto.randomUUID(), message: prompt, approvalMode,
    ...(subjectRef === undefined ? {} : { subjectRef }), ...(attachments.length === 0 ? {} : { attachments }),
  } };
}

function clearEnqueue(ctx: ControllerContext, id: string): void {
  ctx.unresolvedEnqueue = undefined;
  ctx.pendingNavigation.delete(id);
}

export async function enqueue(ctx: ControllerContext, input: EnqueueInput): Promise<void> {
  const history = ctx.history;
  if (ctx.state.turnQueue === undefined || history === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  const operation = reusableEnqueue(ctx, input);
  const submitted = operation ?? newEnqueue(ctx, ctx.state.turnQueue.revision, history, input);
  const id = submitted.request.messageId;
  ctx.unresolvedEnqueue = submitted;
  if (operation === undefined) ctx.pendingNavigation.add(id);
  try { await changeQueued(ctx, submitted); ctx.unresolvedEnqueue = undefined; }
  catch (error) {
    if (!(error instanceof AssistantTurnDeliveryUnknown)) clearEnqueue(ctx, id);
    throw error;
  }
}
