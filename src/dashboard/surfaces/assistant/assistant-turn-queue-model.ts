import type { AssistantM1ConversationWire, AssistantTurnOperation, AssistantWorksheetScope } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_FAILURES } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_UNKNOWN_NOTICE } from './assistant-model.js';
import { CatalogedError } from '../../../models/failures/cataloged-error.js';
import type { AssistantOrigin } from './assistant-origin-model.js';
import { restoredState } from './assistant-transcript-model.js';
import { announceEdit, announceMissingSource, publish, withChain, type Binding, type ControllerContext } from './assistant-controller-state.js';

type Enqueue = Extract<AssistantTurnOperation, { operation: 'enqueue' }>;
type ApprovalMode = NonNullable<Enqueue['request']['approvalMode']>;
type Change = (operation: AssistantTurnOperation) => Promise<void>;
type Revisions = Readonly<{ conversation?: number; queue?: number }>;
export class AssistantTurnDeliveryUnknown extends Error { constructor() { super(ASSISTANT_UNKNOWN_NOTICE); } }
const progressOf = ({ chain, sessions, proposals, turnQueue }: AssistantM1ConversationWire) =>
  JSON.stringify([chain, sessions, proposals, turnQueue?.steerId]);
function queueViewChanged(last: AssistantM1ConversationWire | undefined, view: AssistantM1ConversationWire): boolean {
  return last?.revision !== view.revision || last.turnQueue?.revision !== view.turnQueue?.revision || progressOf(last) !== progressOf(view);
}
type Unresolved = { readonly operation: Enqueue; readonly key: string; readonly onReceived?: (() => void) | undefined; receivedKey?: string };
type QueueTracking = Readonly<{
  pending: Set<string>;
  origins: Map<string, AssistantOrigin>;
  unresolved: { current: Unresolved | undefined };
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
    case 'steer': return saved !== undefined || readback.turnQueue?.steerId === id;
    case 'stop': return saved?.code === 'ASSISTANT_CANCELLED';
    case 'remove': return saved === undefined && queued === undefined;
  }
}

async function readBackChange(operation: AssistantTurnOperation, reading: Promise<AssistantM1ConversationWire | undefined>): Promise<void> {
  const readback = await reading.catch(() => { throw new AssistantTurnDeliveryUnknown(); });
  if (readback === undefined || !readbackSettled(operation, readback)) throw new AssistantTurnDeliveryUnknown();
}

export type CheckedQueue = { revision?: number | undefined };
type SendContext = Readonly<{ revision: number | undefined; spreadsheets: readonly string[]; worksheet?: AssistantWorksheetScope | undefined;
  attachmentsLeftOut?: true | undefined; checked?: CheckedQueue; atPress?: Unresolved | undefined; onReceived?: () => void; receiptOnly?: true | undefined; canDispatch?: () => boolean }>;
type EnqueueContent = Omit<Enqueue['request'], 'conversationId' | 'expectedRevision' | 'messageId'>;

function newEnqueue(ctx: ControllerContext, request: EnqueueContent, revisions: Revisions): Enqueue {
  const { conversationId, state: { turnQueue } } = ctx;
  const { conversation: expectedRevision, queue } = revisions;
  if (turnQueue === undefined || expectedRevision === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  return { operation: 'enqueue', expectedQueueRevision: queue ?? turnQueue.revision, request: {
    conversationId, expectedRevision, messageId: crypto.randomUUID(), ...request,
  } };
}
type ServedQueue = Readonly<{ displayedRevision: () => number | undefined; refresh: () => Promise<AssistantM1ConversationWire | undefined> }>;

const alreadyReceived = () => new CatalogedError('ASSISTANT_EARLIER_MESSAGE_RECEIVED', { disposition: 'refused', retryable: true, wireText: 'catalog' });

async function resolveUnresolved(tracking: QueueTracking, previous: Unresolved, key: string, served: ServedQueue): Promise<number> {
  const view = await served.refresh().catch(() => { throw new AssistantTurnDeliveryUnknown(); });
  if (view?.turnQueue === undefined) throw new AssistantTurnDeliveryUnknown();
  const settled = readbackSettled(previous.operation, view);
  finishEnqueue(tracking, previous.operation.request.messageId, settled);
  if (settled && previous.key === key) throw alreadyReceived();
  return view.turnQueue.revision;
}

function finishEnqueue(tracking: QueueTracking, messageId: string, settled: boolean): void {
  tracking.unresolved.current = undefined;
  if (!settled) forget(tracking, messageId);
}
function forget({ pending, origins }: QueueTracking, messageId: string): void {
  pending.delete(messageId);
  origins.delete(messageId);
}
function earlierSend(previous: Unresolved | undefined, key: string, { atPress, receiptOnly }: Pick<SendContext, 'atPress' | 'receiptOnly'>) {
  if (atPress?.receivedKey === key) throw alreadyReceived();
  return receiptOnly === true && previous?.key !== key ? undefined : previous;
}
function createEnqueue(ctx: ControllerContext, tracking: QueueTracking, change: Change, served: ServedQueue) {
  const { pending, origins, unresolved } = tracking;
  return async (message: string, approvalMode: ApprovalMode, attachments: string[],
    { revision, spreadsheets, worksheet, attachmentsLeftOut, checked = {}, atPress, onReceived, receiptOnly, canDispatch }: SendContext
      = { revision: served.displayedRevision(), spreadsheets: [] }): Promise<void | 'held'> => {
    const { screen, subjectRef, origin } = ctx;
    const request = { message, approvalMode, ...(screen === undefined ? {} : { screen }), ...(subjectRef === undefined ? {} : { subjectRef }), ...(attachments.length === 0 ? {} : { attachments }),
      ...(worksheet === undefined ? {} : { worksheet }), ...(attachmentsLeftOut && { attachmentsLeftOut }) };
    const scope = worksheet === undefined ? undefined : [worksheet.kind, worksheet.libraryId, worksheet.sheetId, worksheet.rowIds];
    const key = JSON.stringify([message, attachments, spreadsheets, scope]);
    const previous = earlierSend(unresolved.current, key, { atPress, receiptOnly });
    if (previous !== undefined) checked.revision = await resolveUnresolved(tracking, previous, key, served);
    if (receiptOnly === true) return;
    if (canDispatch?.() === false) return 'held';
    const submitted = newEnqueue(ctx, request, { conversation: revision, queue: checked.revision });
    const { messageId } = submitted.request;
    unresolved.current = { operation: submitted, key };
    pending.add(messageId);
    origins.set(messageId, origin);
    try {
      await change(submitted);
      finishEnqueue(tracking, messageId, true);
    } catch (error) {
      if (error instanceof AssistantTurnDeliveryUnknown) unresolved.current = { operation: submitted, key, onReceived };
      else finishEnqueue(tracking, messageId, false);
      throw error;
    }
  };
}
function settleReceived(tracking: QueueTracking, view: AssistantM1ConversationWire): void {
  const { current } = tracking.unresolved;
  if (current?.onReceived === undefined || !readbackSettled(current.operation, view)) return;
  current.receivedKey = current.key;
  finishEnqueue(tracking, current.operation.request.messageId, true);
  current.onReceived();
}
type QueueRead = { view: AssistantM1ConversationWire; shown: boolean } | undefined;
async function followQueue(
  ctx: ControllerContext,
  read: (signal: AbortSignal, owner: Binding, paused: () => boolean) => Promise<QueueRead>,
  signal: AbortSignal,
): Promise<AssistantM1ConversationWire | 'deferred' | undefined> {
  const opened = ctx.progressOpen;
  const paused = () => globalThis.document?.visibilityState === 'hidden' || opened && !ctx.progressOpen || ctx.outstanding !== undefined;
  const result = await read(signal, ctx.binding, paused);
  return result?.shown === false ? 'deferred' : result?.view;
}
export function createTurnQueue(ctx: ControllerContext) {
  const { client, history } = ctx;
  const tracking: QueueTracking = { pending: new Set(), origins: new Map(), unresolved: { current: undefined } };
  const restoredRevision = history?.revision();
  let shown: AssistantM1ConversationWire | undefined;
  const displayedRevision = () => shown?.revision ?? restoredRevision;
  const target = (messageId: string) => ({ conversationId: ctx.conversationId, messageId });
  const revised = (messageId: string, expectedQueueRevision: number) => ({ ...target(messageId), expectedQueueRevision });
  async function readQueue(signal: AbortSignal, owner: Binding, paused?: () => boolean): Promise<QueueRead> {
    if (ctx.retired || client.assistantConversation === undefined || history?.observe === undefined) return undefined;
    const view = await client.assistantConversation(ctx.conversationId, signal);
    if (ctx.retired || signal.aborted || owner !== ctx.binding || view.turnQueue === undefined) return undefined;
    if (paused?.()) return { view, shown: false };
    if (!history.observe(view)) return undefined;
    if (ctx.outstanding !== undefined) return { view, shown: false };
    if (queueViewChanged(shown, view)) {
      restoreQueueView(ctx, view, tracking.origins);
      shown = view;
    }
    settleReplies(tracking, view, ctx.conversationId, owner);
    settleRefusals(tracking, view, owner);
    settleReceived(tracking, view);
    return { view, shown: true };
  }
  const refreshQueue = async (signal: AbortSignal, owner = ctx.binding) => (await readQueue(signal, owner))?.view;
  async function change(operation: AssistantTurnOperation): Promise<void> {
    if (ctx.retired || client.assistantChangeTurn === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
    const owner = ctx.binding;
    const { signal } = new AbortController();
    let result;
    try { result = await client.assistantChangeTurn(operation, signal); }
    catch { return readBackChange(operation, refreshQueue(signal, owner)); }
    await Promise.allSettled([refreshQueue(signal, owner)]);
    if (result.state === 'refused') throw new CatalogedError(result.code, { disposition: 'refused', retryable: false, wireText: 'catalog' });
  }
  return {
    refreshQueue,
    followQueue: (signal: AbortSignal) => followQueue(ctx, readQueue, signal),
    displayedRevision,
    unresolved: () => tracking.unresolved.current,
    enqueue: createEnqueue(ctx, tracking, change, { displayedRevision, refresh: () => refreshQueue(new AbortController().signal) }),
    editQueued: (messageId: string, message: string, revision: number) => change({ ...revised(messageId, revision), operation: 'edit', message }),
    removeQueued: (messageId: string) => change({ ...revised(messageId, ctx.state.turnQueue?.revision ?? 0), operation: 'remove' }).then(() => forget(tracking, messageId)),
    steerQueued: (messageId: string) => change({ ...target(messageId), operation: 'steer' }),
    stopTurn: (messageId: string) => change({ ...target(messageId), operation: 'stop' }),
  };
}
