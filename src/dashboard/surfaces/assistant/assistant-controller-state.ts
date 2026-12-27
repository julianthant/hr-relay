import { createChatTitle } from './assistant-chat-title.js';
import { sameAuthority } from '../../app/commands/command-attempt.js';
import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import type { AssistantQueries } from '../../client/index.js';
import { canonicalJsonStringify } from '../../../rules/validation/canonical-json.js';
import type {
  AssistantScreen, AssistantDataTarget, AssistantM1ConversationWire, AssistantModelPreferenceView, AssistantReceipt,
} from '../../../models/dashboard/assistant.js';
import { assistantReducer, type AssistantAction, type AssistantMessage, type AssistantState } from './assistant-model.js';
import { originFor, sentScreen, type AssistantOrigin, type AssistantView } from './assistant-origin-model.js';
import type { AssistantHistory } from './assistant-history-model.js';
import { progressMessages } from './assistant-transcript-model.js';
import type { useToasts } from "../../ds/primitives/toast-model.js";

export type Binding = Readonly<{
  authority: unknown; session?: object; subjectRef?: string; view?: AssistantView; runLabel?: string;
  deferred?: Set<() => void>;
  commands?: Pick<DashboardCommandBinding, 'executor' | 'scope' | 'feedback'>;
  toast?: ReturnType<typeof useToasts>["toast"];
  preferenceChanged?: (view: AssistantModelPreferenceView, saved: boolean) => void;
  onNavigation?: (target: AssistantDataTarget, conversationId: string) => void;
}>;

export interface AssistantControllerHistory {
  readonly title?: ReturnType<typeof createChatTitle> | undefined;
  readonly conversationId: string;
  read(): AssistantState | undefined;
  retain(state: AssistantState): void;
  revision(): number;
  receipt(receipt: AssistantReceipt, refreshNow?: boolean): void;
  available?(): boolean;
  local(text: string): Promise<void>;
  refresh(): Promise<void>;
  sending?(messageId: string): boolean;
  observedOutcome?(messageId: string): AssistantMessage | undefined;
  outcome(messageId: string): Promise<AssistantMessage | undefined>;
  observe?(view: AssistantM1ConversationWire): boolean;
  unsaved(): void;
}

export function historyFor(history: AssistantHistory, chatId: string): AssistantControllerHistory {
  return {
    title: history.title(chatId), conversationId: chatId, available: () => history.has(chatId), read: () => history.read(chatId), retain: state => history.retain(chatId, state),
    revision: () => history.revision(chatId), receipt: history.receipt, local: text => history.local(chatId, text),
    sending: messageId => history.sending(chatId, messageId),
    observedOutcome: messageId => history.observedOutcome(chatId, messageId),
    outcome: messageId => history.outcome(chatId, messageId), refresh: () => history.refresh(chatId),
    observe: view => history.has(chatId) && history.observe(view), unsaved: history.unsaved,
  };
}

export type Outstanding = Readonly<{ requestId: number; messageId: string; abort: AbortController; binding: Binding; onReceived?: (() => void) | undefined }>;

export interface ControllerContext {
  readonly title: ReturnType<typeof createChatTitle> | undefined;
  readonly client: AssistantQueries; readonly history?: AssistantControllerHistory; readonly listeners: Set<() => void>;
  state: AssistantState; binding: Binding; commands: Binding['commands']; screen?: AssistantScreen; subjectRef?: string; origin: AssistantOrigin;
  failed?: Pick<Outstanding, 'messageId' | 'onReceived'>;
  refusal?: AssistantMessage;
  recovery?: Outstanding; outstanding?: Outstanding; retired: boolean; conversationId: string;
}

const emptyState = (): AssistantState => ({ draft: '', messages: [], sequence: 0, turn: { state: 'idle' } });

export function createControllerContext(client: AssistantQueries, binding: Binding, history?: AssistantControllerHistory): ControllerContext {
  const conversationId = history?.conversationId ?? crypto.randomUUID();
  return {
    title: history ? history.title : createChatTitle(conversationId),
    client, history, binding, commands: binding.commands, screen: sentScreen(binding.view), subjectRef: binding.subjectRef,
    origin: originFor(binding.view, binding.subjectRef, binding.runLabel),
    state: history?.read() ?? emptyState(), conversationId,
    listeners: new Set(), retired: false,
  };
}

function keepEqual<Item>(held: readonly Item[] | undefined, next: readonly Item[], idOf: (item: Item) => string): readonly Item[] {
  if (held === undefined || held === next) return next;
  const before = new Map(held.map(item => [idOf(item), item]));
  return next.map(item => {
    const prior = before.get(idOf(item));
    return prior !== undefined && (prior === item || JSON.stringify(prior) === JSON.stringify(item)) ? prior : item;
  });
}

function keepShown(shown: AssistantState, next: AssistantState): AssistantState {
  const messages = keepEqual(shown.messages, next.messages, message => message.id);
  return next.sessions === undefined ? { ...next, messages } : { ...next, messages, sessions: keepEqual(shown.sessions, next.sessions, session => session.runId) };
}

export function retainEdit(ctx: ControllerContext, next: AssistantState): void {
  ctx.state = next;
  ctx.history?.retain(next);
}

export function publish(ctx: ControllerContext, next: AssistantState): void {
  if (ctx.retired) return;
  const edited = next.draft !== ctx.state.draft;
  ctx.state = next === ctx.state ? next : keepShown(ctx.state, next);
  if (edited) ctx.history?.retain(next);
  for (const listener of ctx.listeners) listener();
}

export function publishSettled(ctx: ControllerContext, action: AssistantAction): void {
  const next = assistantReducer(ctx.state, action);
  publish(ctx, { ...next, messages: progressMessages(ctx.state.messages, next.messages) });
}

export function announceEdit(binding: Binding, editId: string | undefined): void {
  if (editId !== undefined) binding.toast?.({ tone: 'success', title: 'Edit applied', key: editId });
}

export function abortTurn(ctx: ControllerContext): void {
  const { outstanding } = ctx;
  if (outstanding === undefined) return;
  publishSettled(ctx, { type: 'uncertain', requestId: outstanding.requestId });
  outstanding.abort.abort();
  ctx.outstanding = undefined;
}

export function subscribe(ctx: ControllerContext, listener: () => void): () => void {
  if (ctx.retired) return () => {};
  ctx.listeners.add(listener);
  return () => { ctx.listeners.delete(listener); };
}

export function retire(ctx: ControllerContext): void {
  if (ctx.retired) return;
  abortTurn(ctx);
  ctx.failed = undefined;
  ctx.recovery = undefined;
  ctx.title?.revoke();
  ctx.retired = true;
  ctx.listeners.clear();
}

export async function refreshSessions(ctx: ControllerContext): Promise<void> {
  const history = ctx.history;
  if (ctx.retired || history === undefined) return;
  const { binding: owner, conversationId: id } = ctx;
  try { await history.refresh(); } catch { return; }
  if (ctx.retired || owner !== ctx.binding || id !== ctx.conversationId) return;
  const sessions = history.read()?.sessions ?? [];
  if (canonicalJsonStringify(ctx.state.sessions ?? []) !== canonicalJsonStringify(sessions)) publish(ctx, { ...ctx.state, sessions });
}

function applyProgress(ctx: ControllerContext, view: AssistantM1ConversationWire): void {
  const { chain, sessions } = view;
  const { messages, turn } = ctx.state;
  if (chain === undefined && !messages.some(message => message.chain?.state === 'running')) return;
  const origin = turn.state === 'idle' ? undefined : turn.origin;
  publish(ctx, { ...ctx.state, messages: progressMessages(messages, messages, chain, origin), sessions });
}

export async function refreshProgress(ctx: ControllerContext, signal: AbortSignal, current: (view: AssistantM1ConversationWire) => boolean): Promise<boolean> {
  if (ctx.client.assistantConversation === undefined) return false;
  const view = await ctx.client.assistantConversation(ctx.conversationId, signal);
  if (!signal.aborted && view.id === ctx.conversationId && current(view)) applyProgress(ctx, view);
  return true;
}

function sameCommandOwner(next: Binding['commands'], held: Binding['commands']): boolean {
  if (next === undefined || held === undefined) return next === held;
  return next.executor === held.executor && next.feedback === held.feedback
    && next.scope.readOnlyReason === held.scope.readOnlyReason && sameAuthority(next.scope, held.scope);
}

function sameBinding(next: Binding, binding: Binding): boolean {
  return next.authority === binding.authority && sameCommandOwner(next.commands, binding.commands) && next.toast === binding.toast
    && next.preferenceChanged === binding.preferenceChanged && next.onNavigation === binding.onNavigation;
}

function reboundState(ctx: ControllerContext): AssistantState {
  const { refusal, state } = ctx;
  if (!refusal || ctx.binding.deferred) return assistantReducer(state, { type: 'cancel' });
  ctx.refusal = undefined;
  return ctx.history?.available?.() === false ? state : { ...state, messages: [...state.messages, refusal] };
}

export function bindController(ctx: ControllerContext, next: Binding): void {
  if (ctx.retired) return;
  ctx.commands = next.commands;
  ctx.screen = sentScreen(next.view);
  ctx.subjectRef = next.subjectRef;
  ctx.origin = originFor(next.view, next.subjectRef, next.runLabel);
  if (sameBinding(next, ctx.binding)) return;
  const sameSession = next.session !== undefined && next.session === ctx.binding.session;
  const { turn } = ctx.state;
  const waitingForReply = turn.state === 'waiting' && ctx.outstanding !== undefined && ctx.outstanding === ctx.recovery;
  if (!sameSession && ctx.binding.session !== undefined) ctx.title?.replace();
  ctx.binding = next;
  if (!sameSession) {
    ctx.recovery = undefined;
    ctx.refusal = undefined;
  }
  if (sameSession && (turn.state === 'failed' || waitingForReply)) return;
  ctx.failed = undefined;
  abortTurn(ctx);
  publish(ctx, reboundState(ctx));
}
