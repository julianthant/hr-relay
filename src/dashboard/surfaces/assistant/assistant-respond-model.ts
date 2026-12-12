import type { AssistantM1RespondEnvelope } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_EFFORT_LABELS, AssistantModelPreferenceSchema, assistantModelLabel } from "../../../models/config/assistant-model-preference.js";
import { ASSISTANT_FAILURES, ASSISTANT_MODEL_COMMAND, AssistantModelPreferenceViewSchema, type AssistantModelPreferenceView } from '../../../models/dashboard/assistant.js';
import { assistantSetupCommand, assistantReducer, type AssistantAction, type AssistantMessage, type AssistantTurn } from './assistant-model.js';
import { replyText } from './assistant-reply-parts-model.js';
import { ASSISTANT_UNSAVED_REPLY } from './assistant-transcript-model.js';
import { abortTurn, publish, refreshProgress, refreshSessions, withoutChainPreview, type AssistantControllerHistory, type Binding, type ControllerContext, type Outstanding } from './assistant-controller-state.js';
import { savePreference } from './assistant-controller-commands.js';

type AssistantM1Result = Extract<AssistantM1RespondEnvelope, { kind: 'result' }>['result'];
type TurnScope = Readonly<{ ctx: ControllerContext; request: Outstanding; requestId: number; messageId: string; current: () => boolean }>;
type ProgressWatch = Readonly<{ start: () => void; stop: () => void }>;
type SentTurn = Readonly<{ prompt: string; staged?: readonly string[]; approvalMode: NonNullable<Exclude<AssistantTurn, { state: 'idle' }>['approvalMode']> }>;
export type ProgressTimer = (run: () => void) => ReturnType<typeof setTimeout>;

function presentResult(result: AssistantM1Result, requestId: number): AssistantMessage {
  const id = `assistant-${requestId}`;
  return result.state === 'answered' ? { id, role: 'assistant', text: replyText(result.reply.parts), parts: result.reply.parts }
    : { id, role: 'assistant', text: ASSISTANT_FAILURES[result.reason], code: result.reason };
}

const preferenceText = (view: AssistantModelPreferenceView) => `Assistant model: ${assistantModelLabel(view.preference.slug)} (${ASSISTANT_EFFORT_LABELS[view.preference.effort]}).`;
const hasSession = (message: AssistantMessage) => message.parts?.some(part => part.kind === 'session') === true;

function notifyEdit(binding: Binding, message: AssistantMessage): void {
  const edit = message.parts?.find(part => part.kind === "text" && part.editId !== undefined);
  if (edit?.kind === "text" && edit.editId !== undefined) binding.toast?.({ tone: "success", title: "Edit applied", key: edit.editId });
  if (message.code === "ASSISTANT_VALUE_NEEDS_SOURCE") binding.toast?.({ tone: "danger", title: "Value needs a source" });
}

async function settleStored({ ctx, request, requestId, messageId, current }: TurnScope): Promise<boolean> {
  const stored = await ctx.history?.outcome(messageId);
  if (stored === undefined || !current()) return false;
  publish(ctx, assistantReducer({ ...withoutChainPreview(ctx), crossCheck: undefined }, { type: 'settle', requestId, message: { ...stored, id: 'assistant-' + requestId } }));
  notifyEdit(request.binding, stored);
  if (hasSession(stored)) await refreshSessions(ctx);
  return true;
}

async function readBack(turn: TurnScope, fallback: AssistantAction): Promise<void> {
  const showFallback = () => {
    if (turn.current()) publish(turn.ctx, assistantReducer({ ...withoutChainPreview(turn.ctx), crossCheck: undefined }, fallback));
  };
  await settleStored(turn).then(settled => { if (!settled) showFallback(); }, showFallback);
}

async function storeLocal(history: AssistantControllerHistory | undefined, message: string): Promise<void> {
  await history?.local(message);
}

async function complete({ ctx, requestId, current }: TurnScope, message: string): Promise<void> {
  if (!current()) return;
  await Promise.allSettled([storeLocal(ctx.history, message)]);
  if (!current()) return;
  publish(ctx, assistantReducer(ctx.state, { type: "settle", requestId, message: { id: 'assistant-' + requestId, role: 'assistant', text: message } }));
}

async function showPreference(turn: TurnScope): Promise<void> {
  const { ctx, request, current } = turn;
  if (ctx.client.assistantModelPreference === undefined) return complete(turn, ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
  const view = AssistantModelPreferenceViewSchema.parse(await ctx.client.assistantModelPreference(request.abort.signal));
  if (!current()) return;
  request.binding.preferenceChanged?.(view, false);
  await complete(turn, preferenceText(view));
}

async function runModelCommand(turn: TurnScope, prompt: string): Promise<void> {
  const { ctx, request, requestId, current } = turn;
  const parts = prompt.trim().split(' ');
  if (parts.length === 1) return showPreference(turn);
  const preference = AssistantModelPreferenceSchema.safeParse({ slug: parts[1], effort: parts[2] });
  if (parts.length !== 3 || !preference.success) return complete(turn, 'Use ' + ASSISTANT_MODEL_COMMAND + ' or ' + ASSISTANT_MODEL_COMMAND + ' SLUG EFFORT.');
  const saved = await savePreference(ctx, preference.data, { owner: request.binding, signal: request.abort.signal, current });
  if (!current()) return;
  if (saved.kind === "uncertain") { publish(ctx, assistantReducer(ctx.state, { type: "uncertain", requestId })); return; }
  await complete(turn, saved.kind === "saved" ? preferenceText(saved.view) : saved.text);
}

function settleAnswer({ ctx, request, requestId }: TurnScope, result: AssistantM1Result, message: AssistantMessage): void {
  notifyEdit(request.binding, message);
  publish(ctx, assistantReducer({ ...withoutChainPreview(ctx), crossCheck: undefined }, { type: "settle", requestId, message }));
  if (result.state === 'answered' && result.reply.navigation !== undefined) {
    request.binding.onNavigation?.(result.reply.navigation, result.reply.acceptedTurn.conversationId);
  }
  if (hasSession(message)) void refreshSessions(ctx);
}

async function sendTurn(turn: TurnScope, { prompt, staged, approvalMode }: SentTurn, progress: ProgressWatch): Promise<void> {
  const { ctx, request, requestId, messageId, current } = turn;
  progress.start();
  const { subjectRef } = ctx.binding;
  const envelope = await ctx.client.assistantRespond({ conversationId: ctx.conversationId, expectedRevision: ctx.history?.revision() ?? 1, messageId, approvalMode,
    message: prompt, ...(subjectRef === undefined ? {} : { subjectRef }), ...(staged?.length ? { attachments: [...staged] } : {}) }, request.abort.signal);
  if (envelope.receipt !== undefined) ctx.history?.receipt(envelope.receipt);
  if (!current()) return;
  const message: AssistantMessage = envelope.kind === 'result' ? presentResult(envelope.result, requestId)
    : { id: 'assistant-' + requestId, role: 'assistant', text: ASSISTANT_UNSAVED_REPLY };
  if (envelope.kind === 'delivery' || (envelope.result.state === 'no-reply' && envelope.result.reason === 'ASSISTANT_USAGE_LIMIT' && envelope.receipt !== undefined)) {
    return readBack(turn, { type: 'settle', requestId, message });
  }
  settleAnswer(turn, envelope.result, message);
}

function progressWatch({ ctx, request, current }: TurnScope, timer: ProgressTimer): ProgressWatch {
  const progress = new AbortController();
  const signal = AbortSignal.any([request.abort.signal, progress.signal]);
  let handle: ReturnType<typeof setTimeout> | undefined;
  const watch = () => {
    if (ctx.client.assistantConversation === undefined || signal.aborted || !current()) return;
    handle = timer(() => { void refreshProgress(ctx, signal, current).then(watch); });
  };
  return { start: watch, stop: () => { progress.abort(); clearTimeout(handle); } };
}

async function respond(ctx: ControllerContext, { requestId, prompt, staged, messageId = crypto.randomUUID(), approvalMode = 'ask' }: Exclude<AssistantTurn, { state: 'idle' }>, timer: ProgressTimer) {
  const request = { requestId, prompt, abort: new AbortController(), binding: ctx.binding };
  ctx.outstanding = request;
  const current = () => !ctx.retired && ctx.outstanding === request && !request.abort.signal.aborted && ctx.binding === request.binding;
  const turn: TurnScope = { ctx, request, requestId, messageId, current };
  const progress = progressWatch(turn, timer);
  try {
    if (assistantSetupCommand(prompt) === 'model') await runModelCommand(turn, prompt);
    else await sendTurn(turn, { prompt, staged, approvalMode }, progress);
  } catch {
    if (current()) await readBack(turn, assistantSetupCommand(prompt) === undefined ? { type: "fail", requestId } : { type: "uncertain", requestId });
  } finally {
    progress.stop();
    if (ctx.outstanding === request) { ctx.outstanding = undefined; ctx.chainPreview = undefined; }
  }
}

export function controllerAction(ctx: ControllerContext, action: AssistantAction, timer: ProgressTimer): void {
  if (ctx.retired) return;
  if (action.type === 'settle' || action.type === 'fail' || action.type === 'uncertain') return;
  if (action.type === 'new-chat') ctx.conversationId = crypto.randomUUID();
  if (action.type === 'new-chat' || action.type === 'cancel') abortTurn(ctx);
  const previous = ctx.state;
  publish(ctx, assistantReducer(ctx.state, action.type === 'send' ? { ...action, messageId: action.messageId ?? crypto.randomUUID() } : action));
  if (ctx.state !== previous && ctx.state.turn.state === 'waiting' && (action.type === 'send' || action.type === 'retry')) void respond(ctx, ctx.state.turn, timer);
}

