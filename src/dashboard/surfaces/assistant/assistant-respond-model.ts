import { ASSISTANT_EFFORT_LABELS, AssistantModelPreferenceSchema, assistantModelLabel } from "../../../models/config/assistant-model-preference.js";
import {
  ASSISTANT_FAILURES, ASSISTANT_MODEL_COMMAND, AssistantModelPreferenceViewSchema,
  type AssistantM1RespondEnvelope, type AssistantModelPreferenceView,
} from '../../../models/dashboard/assistant.js';
import { assistantSetupCommand, assistantReducer, type AssistantAction, type AssistantMessage, type AssistantState, type AssistantTurn } from './assistant-model.js';
import { replyText } from './assistant-reply-parts-model.js';
import { ASSISTANT_UNSAVED_REPLY } from './assistant-transcript-model.js';
import {
  abortTurn, publish, publishSettled, refreshSessions, retainEdit,
  type AssistantControllerHistory, type ControllerContext, type Outstanding,
} from './assistant-controller-state.js';
import { displayDirect, hasSession, live, notifyEdit, ownsDirectTurn, pending, readBack, recoverDirect } from './assistant-direct-recovery.js';
import { savePreference } from './assistant-controller-commands.js';

type AssistantM1Result = Extract<AssistantM1RespondEnvelope, { kind: 'result' }>['result'];
type SentTurn = Exclude<AssistantTurn, { state: 'idle' }>;

const replyLine = (requestId: number, text: string) => ({ id: `assistant-${requestId}`, role: 'assistant' as const, text });
function presentResult(result: AssistantM1Result, requestId: number): AssistantMessage {
  if (result.state !== 'answered') return { ...replyLine(requestId, ASSISTANT_FAILURES[result.reason]), code: result.reason };
  const { parts } = result.reply;
  return { ...replyLine(requestId, replyText(parts)), parts };
}
const preferenceText = ({ preference }: AssistantModelPreferenceView) =>
  `Assistant model: ${assistantModelLabel(preference.slug)} (${ASSISTANT_EFFORT_LABELS[preference.effort]}).`;

async function storeLocal(history: AssistantControllerHistory | undefined, message: string): Promise<void> {
  await history?.local(message);
}
async function complete(ctx: ControllerContext, request: Outstanding, text: string): Promise<void> {
  if (!live(ctx, request)) return;
  await Promise.allSettled([storeLocal(ctx.history, text)]);
  if (!live(ctx, request)) return;
  const { requestId } = request;
  publish(ctx, assistantReducer(ctx.state, { type: "settle", requestId, message: replyLine(requestId, text) }));
  request.onReceived?.();
}
async function showPreference(ctx: ControllerContext, request: Outstanding): Promise<void> {
  const { client } = ctx;
  if (client.assistantModelPreference === undefined) return complete(ctx, request, ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
  const view = AssistantModelPreferenceViewSchema.parse(await client.assistantModelPreference(request.abort.signal));
  if (!live(ctx, request)) return;
  request.binding.preferenceChanged?.(view, false);
  await complete(ctx, request, preferenceText(view));
}

async function runModelCommand(ctx: ControllerContext, request: Outstanding, prompt: string): Promise<void> {
  const parts = prompt.trim().split(' ');
  if (parts.length === 1) return showPreference(ctx, request);
  const preference = AssistantModelPreferenceSchema.safeParse({ slug: parts[1], effort: parts[2] });
  if (parts.length !== 3 || !preference.success) {
    return complete(ctx, request, `Use ${ASSISTANT_MODEL_COMMAND} or ${ASSISTANT_MODEL_COMMAND} SLUG EFFORT.`);
  }
  const saved = await savePreference(ctx, preference.data, request, () => live(ctx, request));
  if (!live(ctx, request)) return;
  if (saved.kind === "uncertain") {
    publish(ctx, assistantReducer(ctx.state, { type: "uncertain", requestId: request.requestId }));
    return;
  }
  await complete(ctx, request, saved.kind === "saved" ? preferenceText(saved.view) : saved.text);
}

function settleAnswer(ctx: ControllerContext, { requestId, binding }: Outstanding, result: AssistantM1Result, message: AssistantMessage): void {
  notifyEdit(binding, message);
  publishSettled(ctx, { type: "settle", requestId, message });
  if (result.state === 'answered' && result.reply.navigation !== undefined) {
    binding.onNavigation?.(result.reply.navigation, result.reply.acceptedTurn.conversationId);
  }
  if (hasSession(message)) void refreshSessions(ctx);
}

function turnContext({ staged, screen, subjectRef, worksheet, attachmentsLeftOut }: SentTurn) {
  return {
    ...(subjectRef === undefined ? {} : { subjectRef }), ...(screen === undefined ? {} : { screen }),
    ...(staged?.length ? { attachments: [...staged] } : {}), ...(worksheet === undefined ? {} : { worksheet }),
    ...(attachmentsLeftOut && { attachmentsLeftOut }),
  };
}

const refusedBeforeAcceptance = (envelope: AssistantM1RespondEnvelope) =>
  envelope.receipt === undefined && envelope.kind === 'result' && envelope.result.state === 'no-reply' && envelope.result.turn === null;

function lateResult(ctx: ControllerContext, request: Outstanding, envelope: AssistantM1RespondEnvelope, accepted: boolean) {
  const { requestId } = request;
  if (envelope.kind === 'result' && (accepted || refusedBeforeAcceptance(envelope))) {
    displayDirect(ctx, request, presentResult(envelope.result, requestId), !accepted);
    if (accepted && pending(ctx, request) && ctx.binding.deferred) publishSettled(ctx, { type: 'uncertain', requestId });
    return;
  }
  return readBack(ctx, request, { type: 'uncertain', requestId });
}

function acceptReceipt(ctx: ControllerContext, request: Outstanding, envelope: AssistantM1RespondEnvelope): boolean {
  const { receipt } = envelope;
  if (receipt?.conversationId !== ctx.conversationId || receipt.messageId !== request.messageId) return false;
  ctx.history?.receipt(receipt, live(ctx, request));
  request.onReceived?.();
  if (envelope.kind === 'result' && envelope.result.state === 'answered' && receipt.delivery === 'answered') {
    ctx.title?.answered(envelope.result.reply.acceptedTurn, receipt.revision);
  }
  return true;
}

function readDelivery(ctx: ControllerContext, request: Outstanding, sending: boolean) {
  const { requestId } = request;
  if (sending && ctx.history) return readBack(ctx, request, { type: 'uncertain', requestId });
  return readBack(ctx, request, { type: 'settle', requestId, message: replyLine(requestId, ASSISTANT_UNSAVED_REPLY) });
}

async function sendTurn(ctx: ControllerContext, request: Outstanding, turn: SentTurn): Promise<void> {
  const { prompt: message, approvalMode = 'ask' } = turn;
  const { client, history, conversationId } = ctx;
  const { requestId, messageId } = request;
  ctx.title?.submit(messageId, message, request.binding.session);
  const envelope = await client.assistantRespond({
    conversationId, expectedRevision: history?.revision() ?? 1, messageId, approvalMode, message, ...turnContext(turn),
  }, request.abort.signal);
  const { receipt } = envelope;
  if (!live(ctx, request) && !ownsDirectTurn(ctx, request)) return;
  const accepted = acceptReceipt(ctx, request, envelope);
  if (!live(ctx, request) || ctx.binding.deferred) return lateResult(ctx, request, envelope, accepted);
  if (envelope.kind === 'delivery') return readDelivery(ctx, request, accepted && envelope.receipt.delivery === 'sending');
  const { result } = envelope;
  const reply = presentResult(result, requestId);
  if (refusedBeforeAcceptance(envelope)) return displayDirect(ctx, request, reply, true);
  if (result.state === 'no-reply' && result.reason === 'ASSISTANT_USAGE_LIMIT' && receipt !== undefined) {
    return readBack(ctx, request, { type: 'settle', requestId, message: reply });
  }
  settleAnswer(ctx, request, result, reply);
}

function receiptCallback(ctx: ControllerContext, action: AssistantAction, messageId: string) {
  const retry = ctx.failed;
  ctx.failed = undefined;
  let receive = action.type === 'send' ? action.onDispatch?.() : retry?.messageId === messageId ? retry.onReceived : undefined;
  return () => {
    const settle = receive;
    receive = undefined;
    settle?.();
  };
}

async function respond(ctx: ControllerContext, turn: SentTurn, action: AssistantAction) {
  const { requestId, prompt, messageId = crypto.randomUUID() } = turn;
  const onReceived = receiptCallback(ctx, action, messageId);
  const request = { requestId, messageId, onReceived, abort: new AbortController(), binding: ctx.binding };
  ctx.outstanding = request;
  const setup = assistantSetupCommand(prompt);
  if (setup === undefined) ctx.recovery = request;
  try {
    if (setup === 'model') await runModelCommand(ctx, request, prompt);
    else await sendTurn(ctx, request, turn);
  } catch {
    if (pending(ctx, request) || setup === undefined && ownsDirectTurn(ctx, request)) await readBack(ctx, request, { type: setup === undefined ? "fail" : "uncertain", requestId });
  } finally {
    if (ctx.outstanding === request) ctx.outstanding = undefined;
    if (ctx.recovery === request && ctx.state.turn.state !== 'unknown') ctx.recovery = undefined;
    recoverDirect(ctx);
  }
}

function editShows({ draft, turn }: AssistantState, value: string): boolean {
  const offersRetry = (text: string) => turn.state === 'failed' && text === turn.prompt;
  return offersRetry(draft) !== offersRetry(value) || assistantSetupCommand(draft) !== assistantSetupCommand(value);
}

function editDraft(ctx: ControllerContext, action: Extract<AssistantAction, { type: 'edit' }>): void {
  const next = assistantReducer(ctx.state, action);
  if (editShows(ctx.state, action.value)) publish(ctx, next);
  else retainEdit(ctx, next);
}

function interruptTurn(ctx: ControllerContext, type: 'cancel' | 'new-chat') {
  if (type === 'new-chat') {
    ctx.recovery = undefined;
    ctx.title?.revoke();
    ctx.conversationId = crypto.randomUUID();
  }
  ctx.failed = undefined;
  abortTurn(ctx);
  recoverDirect(ctx);
}

export function controllerAction(ctx: ControllerContext, action: AssistantAction): void {
  const { type } = action;
  if (ctx.retired || type === 'settle' || type === 'fail' || type === 'uncertain') return;
  if (action.type === 'edit') {
    editDraft(ctx, action);
    return;
  }
  ctx.refusal = undefined;
  if (type === 'new-chat' || type === 'cancel') interruptTurn(ctx, type);
  const previous = ctx.state;
  publish(ctx, assistantReducer(previous, action.type === 'send'
    ? { ...action, messageId: action.messageId ?? crypto.randomUUID(), screen: ctx.screen, subjectRef: ctx.subjectRef, origin: ctx.origin }
    : action));
  const { turn } = ctx.state;
  if (ctx.state !== previous && turn.state === 'waiting' && (type === 'send' || type === 'retry')) void respond(ctx, turn, action);
}
