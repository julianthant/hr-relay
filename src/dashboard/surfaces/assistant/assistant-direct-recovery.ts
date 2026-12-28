import type { AssistantAction, AssistantMessage } from './assistant-model.js';
import { announceEdit, publish, publishSettled, refreshSessions, type Binding, type ControllerContext, type Outstanding } from './assistant-controller-state.js';
import { progressMessages } from './assistant-transcript-model.js';

export function ownsDirectTurn(ctx: ControllerContext, request: Outstanding): boolean {
  const { history, binding, state: { turn } } = ctx;
  const available = history === undefined ? !request.abort.signal.aborted : history.conversationId === ctx.conversationId && history.available?.() !== false;
  return !ctx.retired && available
    && request.binding.session !== undefined && request.binding.session === binding.session
    && (turn.state === 'waiting' || turn.state === 'unknown') && turn.requestId === request.requestId && turn.messageId === request.messageId;
}

export function displayDirect(ctx: ControllerContext, request: Outstanding, message: AssistantMessage, refused = false): void {
  if (!live(ctx, request) && !ownsDirectTurn(ctx, request)) return;
  if (ctx.binding.deferred && !refused) {
    ctx.binding.deferred.add(() => displayDirect(ctx, request, message));
    return;
  }
  const { state } = ctx;
  const optimistic = refused ? state.messages.findLast(row => row.role === 'operator') : undefined;
  const prior = optimistic ? state.messages.filter(row => row !== optimistic) : state.messages;
  ctx.recovery = undefined;
  const origin = state.turn.state === 'idle' ? undefined : state.turn.origin;
  const reply = origin && !message.origin ? { ...message, origin } : message;
  if (ctx.binding.deferred && !request.abort.signal.aborted) ctx.refusal = reply;
  const messages = ctx.binding.deferred ? prior : [...prior, reply];
  publish(ctx, { ...state, messages: progressMessages(state.messages, messages), turn: { state: 'idle' } });
}

export function recoverDirect(ctx: ControllerContext, lost?: Outstanding): void {
  const { recovery, history } = ctx;
  if (!recovery || ctx.binding.deferred || !ownsDirectTurn(ctx, recovery)) return;
  if (recovery !== lost && live(ctx, recovery)) return;
  const stored = history?.observedOutcome?.(recovery.messageId);
  if (!stored && !history?.sending?.(recovery.messageId)) return;
  settleRecovery(ctx, recovery, stored);
}

function settleRecovery(ctx: ControllerContext, recovery: Outstanding, stored: AssistantMessage | undefined): void {
  recovery.onReceived?.();
  if (stored) {
    displayDirect(ctx, recovery, stored);
    ctx.title?.read();
  } else if (ctx.state.turn.state === 'waiting') publishSettled(ctx, { type: 'uncertain', requestId: recovery.requestId });
}

export const pending = (ctx: ControllerContext, request: Outstanding) =>
  !ctx.retired && ctx.outstanding === request && !request.abort.signal.aborted;
export const live = (ctx: ControllerContext, request: Outstanding) => pending(ctx, request) && ctx.binding === request.binding;
export const hasSession = (message: AssistantMessage) => message.parts?.some(part => part.kind === 'session') === true;

export function notifyEdit(binding: Binding, message: AssistantMessage): void {
  const edit = message.parts?.find(part => part.kind === "text" && part.editId !== undefined);
  if (edit?.kind === "text") announceEdit(binding, edit.editId);
}

async function settleStored(ctx: ControllerContext, request: Outstanding): Promise<boolean> {
  const { requestId, messageId } = request;
  if (!live(ctx, request) && !ownsDirectTurn(ctx, request)) return false;
  const owner = ctx.binding;
  if (owner.deferred) {
    owner.deferred.add(() => { void readBack(ctx, request, { type: 'uncertain', requestId }); });
    return false;
  }
  const stored = await ctx.history?.outcome(messageId);
  if (stored === undefined) return false;
  if (!live(ctx, request)) {
    if (!ownsDirectTurn(ctx, request)) return false;
    request.onReceived?.();
    displayDirect(ctx, request, stored);
    ctx.title?.read();
    return !ctx.binding.deferred;
  }
  publishSettled(ctx, { type: 'settle', requestId, message: { ...stored, id: `assistant-${requestId}` } });
  request.onReceived?.();
  ctx.title?.read();
  if (hasSession(stored)) await refreshSessions(ctx);
  return true;
}

export async function readBack(ctx: ControllerContext, request: Outstanding, fallback: AssistantAction): Promise<void> {
  const showFallback = () => {
    if (ctx.recovery === request) recoverDirect(ctx, request);
    if (!pending(ctx, request) || ctx.state.turn.state !== 'waiting') return;
    if (ctx.binding !== request.binding || ctx.binding.deferred) return publishSettled(ctx, { type: 'uncertain', requestId: request.requestId });
    if (fallback.type === 'fail') ctx.failed = { messageId: request.messageId, onReceived: request.onReceived };
    publishSettled(ctx, fallback);
  };
  await settleStored(ctx, request).then(settled => { if (!settled) showFallback(); }, showFallback);
}
