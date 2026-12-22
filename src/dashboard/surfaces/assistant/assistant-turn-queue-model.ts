import type { AssistantM1ConversationWire, AssistantTurnOperation } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_FAILURES } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_UNKNOWN_NOTICE } from './assistant-model.js';
import { subjectRunId, type AssistantOrigin } from './assistant-origin-model.js';
import { restoredState } from './assistant-transcript-model.js';
import { announceEdit, announceMissingSource, publish, withChain, type Binding, type ControllerContext } from './assistant-controller-state.js';

type Enqueue = Extract<AssistantTurnOperation, { operation: 'enqueue' }>;
type ApprovalMode = NonNullable<Enqueue['request']['approvalMode']>;
type Change = (operation: AssistantTurnOperation) => Promise<void>;
type Revisions = Readonly<{ conversation?: number; queue?: number }>;

class AssistantTurnDeliveryUnknown extends Error {
  constructor() { super(ASSISTANT_UNKNOWN_NOTICE); }
}

const progressOf = ({ chain, sessions, crossCheck }: AssistantM1ConversationWire) => JSON.stringify([chain, sessions, crossCheck]);

function queueViewChanged(last: AssistantM1ConversationWire | undefined, view: AssistantM1ConversationWire): boolean {
  return last?.revision !== view.revision || last.turnQueue?.revision !== view.turnQueue?.revision || progressOf(last) !== progressOf(view);
}

type QueueTracking = Readonly<{
  pending: Set<string>;
  origins: Map<string, AssistantOrigin>;
  unresolved: { current: Enqueue | undefined };
}>;

function restoreQueueView(ctx: ControllerContext, view: AssistantM1ConversationWire, origins: ReadonlyMap<string, AssistantOrigin>): void {
  const restored = restoredState(view, origins);
  if (restored === undefined) return;
  const { draft, turn } = ctx.state, activeId = view.turnQueue?.activeId;
  const origin = activeId == null ? undefined : origins.get(activeId);
  publish(ctx, { ...restored, messages: withChain(restored.messages, view, origin), draft, turn });
}

function settleReplies(tracking: QueueTracking, view: AssistantM1ConversationWire, conversationId: string, owner: Binding): void {
  for (const { payload } of view.messages) {
    const record = payload.recording;
    if (record.kind !== 'reply' || !tracking.pending.delete(record.acceptedMessageId)) continue;
    if (record.navigation !== undefined) owner.onNavigation?.(record.navigation, conversationId);
    const edit = payload.parts.find(part => 'editId' in part && part.editId !== undefined);
    if (edit && 'editId' in edit) announceEdit(owner, edit.editId);
  }
}

function settleRefusals(tracking: QueueTracking, view: AssistantM1ConversationWire, owner: Binding): void {
  for (const { id, code, delivery } of view.messages) {
    if (delivery !== 'refused' && delivery !== 'delivery-unknown') continue;
    if (tracking.pending.delete(id) && code === 'ASSISTANT_VALUE_NEEDS_SOURCE') announceMissingSource(owner);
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

const sendKey = ({ message, approvalMode, subjectRef, attachments = [] }: Pick<Enqueue['request'], 'message' | 'approvalMode' | 'subjectRef' | 'attachments'>): string =>
  JSON.stringify([message, approvalMode, subjectRunId(subjectRef), attachments]);

function newEnqueue(ctx: ControllerContext, request: Pick<Enqueue['request'], 'message' | 'approvalMode' | 'attachments' | 'screen' | 'subjectRef'>, revisions: Revisions): Enqueue {
  const { history, conversationId, state: { turnQueue } } = ctx;
  if (turnQueue === undefined || history === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  return { operation: 'enqueue', expectedQueueRevision: revisions.queue ?? turnQueue.revision, request: {
    conversationId, expectedRevision: revisions.conversation ?? history.revision(), messageId: crypto.randomUUID(), ...request,
  } };
}

type ServedQueue = Readonly<{ revision: () => number | undefined; refresh: () => Promise<AssistantM1ConversationWire | undefined> }>;

async function resolveUnresolved(
  previous: Enqueue,
  sameRequest: boolean,
  served: ServedQueue,
  onClear: (settled: boolean) => void,
): Promise<Readonly<{ done: boolean; revisions?: Revisions }>> {
  const view = await served.refresh().catch(() => { throw new AssistantTurnDeliveryUnknown(); });
  if (view?.turnQueue === undefined) throw new AssistantTurnDeliveryUnknown();
  const settled = readbackSettled(previous, view);
  onClear(settled);
  if (settled && sameRequest) return { done: true };
  return { done: false, revisions: { conversation: view.revision, queue: view.turnQueue.revision } };
}

function createEnqueue(ctx: ControllerContext, tracking: QueueTracking, change: Change, served: ServedQueue) {
  const { pending, origins, unresolved } = tracking;
  return async (message: string, approvalMode: ApprovalMode, attachments: string[]): Promise<void> => {
    const { screen, subjectRef, origin } = ctx;
    const request = { message, approvalMode, ...(screen === undefined ? {} : { screen }), ...(subjectRef === undefined ? {} : { subjectRef }), ...(attachments.length === 0 ? {} : { attachments }) };
    const previous = unresolved.current;
    const sameRequest = previous !== undefined && sendKey(previous.request) === sendKey(request);
    let revisions: Revisions = { conversation: served.revision() };
    let repeated = sameRequest ? previous : undefined;
    if (previous !== undefined && (!sameRequest || previous.request.screen !== screen)) {
      const resolved = await resolveUnresolved(previous, sameRequest, served, settled => {
        unresolved.current = undefined;
        if (settled) return;
        pending.delete(previous.request.messageId);
        origins.delete(previous.request.messageId);
      });
      if (resolved.done) return;
      revisions = resolved.revisions ?? revisions;
      repeated = undefined;
    }
    const submitted = repeated ?? newEnqueue(ctx, request, revisions);
    const { messageId } = submitted.request;
    unresolved.current = submitted;
    if (repeated === undefined) {
      pending.add(messageId);
      if (origin !== undefined) origins.set(messageId, origin);
    }
    try {
      await change(submitted);
      unresolved.current = undefined;
    } catch (error) {
      if (!(error instanceof AssistantTurnDeliveryUnknown)) {
        unresolved.current = undefined;
        pending.delete(messageId);
        origins.delete(messageId);
      }
      throw error;
    }
  };
}

export function createTurnQueue(ctx: ControllerContext) {
  const { client, history } = ctx;
  const tracking: QueueTracking = { pending: new Set(), origins: new Map(), unresolved: { current: undefined } };
  let shown: AssistantM1ConversationWire | undefined;
  const target = (messageId: string) => ({ conversationId: ctx.conversationId, messageId });
  const revised = (messageId: string) => ({ ...target(messageId), expectedQueueRevision: ctx.state.turnQueue?.revision ?? 0 });
  async function refreshQueue(signal: AbortSignal, owner = ctx.binding): Promise<AssistantM1ConversationWire | undefined> {
    if (ctx.retired || client.assistantConversation === undefined || history?.observe === undefined) return undefined;
    const view = await client.assistantConversation(ctx.conversationId, signal);
    if (ctx.retired || signal.aborted || owner !== ctx.binding || view.turnQueue === undefined || !history.observe(view)) return undefined;
    if (tracking.unresolved.current !== undefined && readbackSettled(tracking.unresolved.current, view)) tracking.unresolved.current = undefined;
    if (ctx.outstanding !== undefined) return view;
    if (queueViewChanged(shown, view)) {
      restoreQueueView(ctx, view, tracking.origins);
      shown = view;
    }
    settleReplies(tracking, view, ctx.conversationId, owner);
    settleRefusals(tracking, view, owner);
    return view;
  }
  async function change(operation: AssistantTurnOperation): Promise<void> {
    if (ctx.retired || client.assistantChangeTurn === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
    const owner = ctx.binding;
    const { signal } = new AbortController();
    let result;
    try { result = await client.assistantChangeTurn(operation, signal); }
    catch { return readBackChange(operation, refreshQueue(signal, owner)); }
    await Promise.allSettled([refreshQueue(signal, owner)]);
    if (result.state === 'refused') throw new Error(ASSISTANT_FAILURES[result.code]);
  }
  return {
    refreshQueue,
    enqueue: createEnqueue(ctx, tracking, change, { revision: () => shown?.revision, refresh: () => refreshQueue(new AbortController().signal) }),
    editQueued: (messageId: string, message: string) => change({ ...revised(messageId), operation: 'edit', message }),
    removeQueued: (messageId: string) => change({ ...revised(messageId), operation: 'remove' }).then(() => {
      tracking.pending.delete(messageId);
      tracking.origins.delete(messageId);
    }),
    stopTurn: (messageId: string) => change({ ...target(messageId), operation: 'stop' }),
  };
}
