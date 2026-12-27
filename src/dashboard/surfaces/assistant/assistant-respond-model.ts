import { ASSISTANT_EFFORT_LABELS, AssistantModelPreferenceSchema, assistantModelLabel } from "../../../models/config/assistant-model-preference.js";
import {
  ASSISTANT_FAILURES, ASSISTANT_MODEL_COMMAND, AssistantModelPreferenceViewSchema,
  type AssistantM1RespondEnvelope, type AssistantModelPreferenceView,
} from '../../../models/dashboard/assistant.js';
import { assistantSetupCommand, assistantReducer, type AssistantAction, type AssistantMessage, type AssistantState, type AssistantTurn } from './assistant-model.js';
import { replyText } from './assistant-reply-parts-model.js';
import { ASSISTANT_UNSAVED_REPLY } from './assistant-transcript-model.js';
import {
  abortTurn, announceEdit, ownsDirectTurn, publish, publishSettled, refreshSessions, restoreDirectTurn, retainEdit,
  type AssistantControllerHistory, type Binding, type ControllerContext, type Outstanding,
} from './assistant-controller-state.js';
import { savePreference } from './assistant-controller-commands.js';

type AssistantM1Result = Extract<AssistantM1RespondEnvelope, { kind: 'result' }>['result'];
type SentTurn = Exclude<AssistantTurn, { state: 'idle' }>;

const pending = (ctx: ControllerContext, request: Outstanding) =>
  !ctx.retired && ctx.outstanding === request && !request.abort.signal.aborted;
const live = (ctx: ControllerContext, request: Outstanding) => pending(ctx, request) && ctx.binding === request.binding;
const replyLine = (requestId: number, text: string) => ({ id: `assistant-${requestId}`, role: 'assistant' as const, text });

function presentResult(result: AssistantM1Result, requestId: number): AssistantMessage {
  if (result.state !== 'answered') return { ...replyLine(requestId, ASSISTANT_FAILURES[result.reason]), code: result.reason };
  const { parts } = result.reply;
  return { ...replyLine(requestId, replyText(parts)), parts };
}

const preferenceText = ({ preference }: AssistantModelPreferenceView) =>
  `Assistant model: ${assistantModelLabel(preference.slug)} (${ASSISTANT_EFFORT_LABELS[preference.effort]}).`;
const hasSession = (message: AssistantMessage) => message.parts?.some(part => part.kind === 'session') === true;

function notifyEdit(binding: Binding, message: AssistantMessage): void {
  const edit = message.parts?.find(part => part.kind === "text" && part.editId !== undefined);
  if (edit?.kind === "text") announceEdit(binding, edit.editId);
}

async function settleStored(ctx: ControllerContext, request: Outstanding, refreshed = false): Promise<boolean> {
  const { requestId, messageId, binding } = request;
  if (!live(ctx, request) && !ownsDirectTurn(ctx, request)) return false;
  const owner = ctx.binding;
  if (!live(ctx, request) && owner.deferred) {
    owner.deferred.add(() => { void readBack(ctx, request, { type: 'uncertain', requestId }); });
    return false;
  }
  const stored = await ctx.history?.outcome(messageId);
  if (stored === undefined) return false;
  if (owner !== ctx.binding) return !refreshed && ownsDirectTurn(ctx, request) && settleStored(ctx, request, true);
  if (!live(ctx, request)) return restoreDirectTurn(ctx, request, stored);
  publishSettled(ctx, { type: 'settle', requestId, message: { ...stored, id: `assistant-${requestId}` } });
  request.onReceived?.();
  notifyEdit(binding, stored);
  if (hasSession(stored)) await refreshSessions(ctx);
  return true;
}

async function readBack(ctx: ControllerContext, request: Outstanding, fallback: AssistantAction): Promise<void> {
  const showFallback = () => {
    if (!pending(ctx, request)) return;
    if (ctx.binding !== request.binding) return publishSettled(ctx, { type: 'uncertain', requestId: request.requestId });
    if (fallback.type === 'fail') ctx.failed = { messageId: request.messageId, onReceived: request.onReceived };
    publishSettled(ctx, fallback);
  };
  await settleStored(ctx, request).then(settled => { if (!settled) showFallback(); }, showFallback);
}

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

async function sendTurn(ctx: ControllerContext, request: Outstanding, turn: SentTurn): Promise<void> {
  const { prompt: message, approvalMode = 'ask' } = turn;
  const { client, history, conversationId } = ctx;
  const { requestId, messageId } = request;
  const envelope = await client.assistantRespond({
    conversationId, expectedRevision: history?.revision() ?? 1, messageId, approvalMode, message, ...turnContext(turn),
  }, request.abort.signal);
  const { receipt } = envelope;
  if (!live(ctx, request) && !ownsDirectTurn(ctx, request)) return;
  if (receipt?.conversationId === conversationId && receipt.messageId === messageId) {
    history?.receipt(receipt, live(ctx, request));
    request.onReceived?.();
  }
  if (!live(ctx, request)) {
    if (pending(ctx, request) && refusedBeforeAcceptance(envelope)) return publish(ctx, { ...ctx.state, turn: { state: 'idle' } });
    return readBack(ctx, request, { type: 'uncertain', requestId });
  }
  if (envelope.kind === 'delivery') return readBack(ctx, request, { type: 'settle', requestId, message: replyLine(requestId, ASSISTANT_UNSAVED_REPLY) });
  const { result } = envelope;
  const reply = presentResult(result, requestId);
  if (result.state === 'no-reply' && result.reason === 'ASSISTANT_USAGE_LIMIT' && receipt !== undefined) {
    return readBack(ctx, request, { type: 'settle', requestId, message: reply });
  }
  settleAnswer(ctx, request, result, reply);
}

async function respond(ctx: ControllerContext, turn: SentTurn, action: AssistantAction) {
  const { requestId, prompt, messageId = crypto.randomUUID() } = turn;
  const retry = ctx.failed;
  ctx.failed = undefined;
  const onReceived = action.type === 'send' ? action.onDispatch?.() : retry?.messageId === messageId ? retry.onReceived : undefined;
  const request = { requestId, messageId, onReceived, abort: new AbortController(), binding: ctx.binding };
  ctx.outstanding = request;
  const setup = assistantSetupCommand(prompt);
  try {
    if (setup === 'model') await runModelCommand(ctx, request, prompt);
    else await sendTurn(ctx, request, turn);
  } catch {
    if (pending(ctx, request) || setup === undefined && ownsDirectTurn(ctx, request)) await readBack(ctx, request, { type: setup === undefined ? "fail" : "uncertain", requestId });
  } finally {
    if (ctx.outstanding === request) ctx.outstanding = undefined;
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

export function controllerAction(ctx: ControllerContext, action: AssistantAction): void {
  const { type } = action;
  if (ctx.retired || type === 'settle' || type === 'fail' || type === 'uncertain') return;
  if (action.type === 'edit') {
    editDraft(ctx, action);
    return;
  }
  if (type === 'new-chat') ctx.conversationId = crypto.randomUUID();
  if (type === 'new-chat' || type === 'cancel') {
    ctx.failed = undefined;
    abortTurn(ctx);
  }
  const previous = ctx.state;
  publish(ctx, assistantReducer(previous, action.type === 'send'
    ? { ...action, messageId: action.messageId ?? crypto.randomUUID(), screen: ctx.screen, subjectRef: ctx.subjectRef, origin: ctx.origin }
    : action));
  const { turn } = ctx.state;
  if (ctx.state !== previous && turn.state === 'waiting' && (type === 'send' || type === 'retry')) void respond(ctx, turn, action);
}
