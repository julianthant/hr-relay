import { ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantTurnOperation, type AssistantWorksheetScope } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_UNKNOWN_NOTICE } from './assistant-model.js';
import { CatalogedError } from '../../../models/failures/cataloged-error.js';
import type { AssistantOrigin } from './assistant-origin-model.js';
import { restoredState } from './assistant-transcript-model.js';
import { announceEdit, publish, type Binding, type ControllerContext } from './assistant-controller-state.js';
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
  pending: Map<string, Binding>;
  origins: Map<string, AssistantOrigin>;
  unresolved: { current: Unresolved | undefined };
}>;
function restoreQueueView(ctx: ControllerContext, view: AssistantM1ConversationWire, origins: ReadonlyMap<string, AssistantOrigin>): void {
  const restored = restoredState(view, origins, ctx.state.messages);
  if (restored === undefined) return;
  const { draft, turn } = ctx.state;
  publish(ctx, { ...restored, draft, turn });
}
function settleReplies(tracking: QueueTracking, view: AssistantM1ConversationWire, conversationId: string, owner: Binding): void {
  if (!tracking.pending.size) return;
  for (const { id, delivery, payload } of view.messages) {
    if (delivery === 'refused' || delivery === 'delivery-unknown') tracking.pending.delete(id);
    const record = payload.recording;
    if (record.kind !== 'reply') continue;
    const submitted = tracking.pending.get(record.acceptedMessageId);
    if (!tracking.pending.delete(record.acceptedMessageId) || submitted !== owner) continue;
    if (record.navigation !== undefined) owner.onNavigation?.(record.navigation, conversationId);
    const edit = payload.parts.find(part => 'editId' in part && part.editId !== undefined);
    if (edit && 'editId' in edit) announceEdit(owner, edit.editId);
  }
}
function readbackSettled(operation: AssistantTurnOperation, readback: AssistantM1ConversationWire): boolean {
  const id = operation.operation === 'enqueue' ? operation.request.messageId : operation.messageId;
  const saved = readback.messages.find(row => row.id === id);
  const queued = readback.turnQueue?.items.find(row => row.messageId === id);
  switch (operation.operation) {
    case 'enqueue': return readback.id === operation.request.conversationId && (saved !== undefined || queued !== undefined);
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
  attachmentsLeftOut?: true | undefined; checked?: CheckedQueue; atPress?: Unresolved | undefined; isCurrent?: () => boolean; onReceived?: () => void }>;
type EnqueueContent = Omit<Enqueue['request'], 'conversationId' | 'expectedRevision' | 'messageId'>;
function newEnqueue(ctx: ControllerContext, request: EnqueueContent, { conversation: expectedRevision, queue }: Revisions): Enqueue {
  const { conversationId, state: { turnQueue } } = ctx;
  if (turnQueue === undefined || expectedRevision === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  return { operation: 'enqueue', expectedQueueRevision: queue ?? turnQueue.revision, request: {
    conversationId, expectedRevision, messageId: crypto.randomUUID(), ...request,
  } };
}
type ServedQueue = Readonly<{ title: ControllerContext['title']; displayedRevision: () => number | undefined; refresh: () => Promise<AssistantM1ConversationWire | undefined> }>;
const alreadyReceived = () => new CatalogedError('ASSISTANT_EARLIER_MESSAGE_RECEIVED', { disposition: 'refused', retryable: true, wireText: 'catalog' });
async function resolveUnresolved(tracking: QueueTracking, previous: Unresolved, key: string, served: ServedQueue): Promise<number> {
  const view = await served.refresh().catch(() => { throw new AssistantTurnDeliveryUnknown(); });
  if (view?.turnQueue === undefined) throw new AssistantTurnDeliveryUnknown();
  const settled = readbackSettled(previous.operation, view);
  if (tracking.unresolved.current === previous) {
    if (!settled && !previous.receivedKey) served.title?.unreceived(previous.operation, view);
    if (settled && previous.onReceived) settleReceived(tracking, view);
    else finishEnqueue(tracking, previous.operation.request.messageId, settled);
  }
  if (settled && previous.key === key) throw alreadyReceived();
  return view.turnQueue.revision;
}
function finishEnqueue(tracking: QueueTracking, messageId: string, settled: boolean): void {
  if (tracking.unresolved.current?.operation.request.messageId === messageId) tracking.unresolved.current = undefined;
  if (!settled) forget(tracking, messageId);
}
function forget({ pending, origins }: QueueTracking, messageId: string): void {
  pending.delete(messageId);
  origins.delete(messageId);
}
export function worksheetIdentity(worksheet?: AssistantWorksheetScope) {
  return worksheet === undefined ? undefined : [worksheet.kind, worksheet.libraryId, worksheet.sheetId, worksheet.rowIds];
}
function createEnqueue(ctx: ControllerContext, tracking: QueueTracking, change: Change, served: ServedQueue) {
  return async (message: string, approvalMode: ApprovalMode, attachments: string[],
    { revision, spreadsheets, worksheet, attachmentsLeftOut, checked = {}, atPress, isCurrent, onReceived }: SendContext
      = { revision: served.displayedRevision(), spreadsheets: [] }): Promise<void> => {
    const { screen, subjectRef, origin } = ctx;
    const request = { message, approvalMode, ...(screen === undefined ? {} : { screen }), ...(subjectRef === undefined ? {} : { subjectRef }), ...(attachments.length === 0 ? {} : { attachments }),
      ...(worksheet === undefined ? {} : { worksheet }), ...(attachmentsLeftOut && { attachmentsLeftOut }) };
    const previous = tracking.unresolved.current;
    const key = JSON.stringify([message, attachments, spreadsheets, worksheetIdentity(worksheet)]);
    if (atPress?.receivedKey === key) throw alreadyReceived();
    if (previous !== undefined) checked.revision = await resolveUnresolved(tracking, previous, key, served);
    if (isCurrent && !isCurrent()) throw new Error(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
    const submitted = newEnqueue(ctx, request, { conversation: revision, queue: checked.revision });
    const entry = tracking.unresolved.current = { operation: submitted, key };
    ctx.title?.submit(submitted.request.messageId, message, ctx.binding.session, key);
    tracking.pending.set(submitted.request.messageId, ctx.binding);
    tracking.origins.set(submitted.request.messageId, origin);
    return submit(tracking, entry, change, onReceived);
  };
}
async function submit(tracking: QueueTracking, entry: Unresolved, change: Change, onReceived?: () => void) {
  const { messageId } = entry.operation.request;
  try { await change(entry.operation); }
  catch (error) {
    if (error instanceof AssistantTurnDeliveryUnknown && entry.receivedKey !== undefined) return finishEnqueue(tracking, messageId, true);
    if (error instanceof AssistantTurnDeliveryUnknown && tracking.unresolved.current === entry) tracking.unresolved.current = { ...entry, onReceived };
    else finishEnqueue(tracking, messageId, false);
    throw error;
  }
  finishEnqueue(tracking, messageId, true);
}
function settleReceived(tracking: QueueTracking, view: AssistantM1ConversationWire): void {
  const { current } = tracking.unresolved;
  if (!current || !readbackSettled(current.operation, view)) return;
  current.receivedKey = current.key;
  if (!current.onReceived) return;
  finishEnqueue(tracking, current.operation.request.messageId, true);
  current.onReceived();
}

async function changeTurn(ctx: ControllerContext, operation: AssistantTurnOperation,
  refreshQueue: (signal: AbortSignal, owner: Binding) => Promise<AssistantM1ConversationWire | undefined>): Promise<void> {
  const { client } = ctx;
  if (ctx.retired || client.assistantChangeTurn === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
  const owner = ctx.binding;
  const { signal } = new AbortController();
  let result;
  try { result = await client.assistantChangeTurn(operation, signal); }
  catch { return readBackChange(operation, refreshQueue(signal, owner)); }
  const [read] = await Promise.allSettled([refreshQueue(signal, owner)]);
  if (result.state === 'refused' && operation.operation === 'enqueue' && read.status === 'fulfilled' && read.value) ctx.title?.unreceived(operation, read.value);
  if (result.state === 'refused') throw new CatalogedError(result.code, { disposition: 'refused', retryable: false, wireText: 'catalog' });
}

function staleQueue(ctx: ControllerContext, signal: AbortSignal, view: AssistantM1ConversationWire): boolean {
  return ctx.retired || signal.aborted || view.id !== ctx.conversationId || view.turnQueue === undefined;
}
export function createTurnQueue(ctx: ControllerContext) {
  const { client, history } = ctx;
  const tracking: QueueTracking = { pending: new Map(), origins: new Map(), unresolved: { current: undefined } };
  const restoredRevision = history?.revision();
  let shown: AssistantM1ConversationWire | undefined;
  const displayedRevision = () => shown?.revision ?? restoredRevision;
  const target = (messageId: string) => ({ conversationId: ctx.conversationId, messageId });
  const revised = (messageId: string, expectedQueueRevision: number) => ({ ...target(messageId), expectedQueueRevision });
  function showQueue(view: AssistantM1ConversationWire, owner: Binding): boolean {
    if (ctx.outstanding !== undefined) return false;
    if (queueViewChanged(shown, view)) {
      restoreQueueView(ctx, view, tracking.origins);
      shown = view;
    }
    ctx.title?.read(view);
    settleReplies(tracking, view, ctx.conversationId, owner);
    return true;
  }
  async function readQueue(signal: AbortSignal, owner: Binding): Promise<{ view: AssistantM1ConversationWire; shown: boolean } | undefined> {
    if (ctx.retired || client.assistantConversation === undefined || history?.observe === undefined) return undefined;
    const view = await client.assistantConversation(ctx.conversationId, signal);
    if (staleQueue(ctx, signal, view)) return undefined;
    if (owner !== ctx.binding) {
      if (!owner.session || owner.session !== ctx.binding.session) return undefined;
      settleReceived(tracking, view);
      if (history.observe(view)) ctx.title?.read(view);
      return { view, shown: false };
    }
    if (!history.observe(view)) return undefined;
    settleReceived(tracking, view);
    return { view, shown: showQueue(view, owner) };
  }
  const refreshQueue = async (signal: AbortSignal, owner = ctx.binding) => (await readQueue(signal, owner))?.view;
  async function followQueue(signal: AbortSignal): Promise<AssistantM1ConversationWire | 'deferred' | undefined> {
    const read = await readQueue(signal, ctx.binding);
    return read?.shown === false ? 'deferred' : read?.view;
  }
  const change: Change = operation => changeTurn(ctx, operation, refreshQueue);
  return {
    refreshQueue,
    followQueue,
    displayedRevision,
    unresolved: () => tracking.unresolved.current,
    enqueue: createEnqueue(ctx, tracking, change, { title: ctx.title, displayedRevision, refresh: () => refreshQueue(new AbortController().signal) }),
    editQueued: (messageId: string, message: string, revision: number) => change({ ...revised(messageId, revision), operation: 'edit', message }),
    removeQueued: (messageId: string) => change({ ...revised(messageId, ctx.state.turnQueue?.revision ?? 0), operation: 'remove' }).then(() => forget(tracking, messageId)),
    steerQueued: (messageId: string) => change({ ...target(messageId), operation: 'steer' }),
    stopTurn: (messageId: string) => change({ ...target(messageId), operation: 'stop' }),
  };
}
