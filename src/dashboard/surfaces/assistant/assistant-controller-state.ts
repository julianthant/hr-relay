import { sameAuthority } from '../../app/commands/command-attempt.js';
import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import type { AssistantQueries } from '../../client/index.js';
import { readWithDeadline } from '../../client/read-deadline.js';
import { canonicalJsonStringify } from '../../../rules/validation/canonical-json.js';
import type {
  AssistantScreen, AssistantDataTarget, AssistantM1ConversationWire, AssistantModelPreferenceView, AssistantReceipt, AssistantSessionView,
} from '../../../models/dashboard/assistant.js';
import { assistantReducer, type AssistantAction, type AssistantMessage, type AssistantState } from './assistant-model.js';
import { originFor, sentScreen, type AssistantOrigin, type AssistantView } from './assistant-origin-model.js';
import type { AssistantHistory } from './assistant-history-model.js';
import { replyText } from './assistant-reply-parts-model.js';
import type { useToasts } from "../../ds/primitives/toast-model.js";

export type Binding = Readonly<{
  authority: unknown; subjectRef?: string; view?: AssistantView; runLabel?: string;
  commands?: Pick<DashboardCommandBinding, 'executor' | 'scope' | 'feedback'>;
  toast?: ReturnType<typeof useToasts>["toast"];
  preferenceChanged?: (view: AssistantModelPreferenceView, saved: boolean) => void;
  onNavigation?: (target: AssistantDataTarget, conversationId: string) => void;
}>;

export interface AssistantControllerHistory {
  readonly conversationId: string;
  read(): AssistantState | undefined;
  retain(state: AssistantState): void;
  revision(): number;
  receipt(receipt: AssistantReceipt): void;
  local(text: string): Promise<void>;
  refresh(): Promise<void>;
  outcome(messageId: string): Promise<AssistantMessage | undefined>;
  observe?(view: AssistantM1ConversationWire): boolean;
  unsaved(): void;
}

export function historyFor(history: AssistantHistory, chatId: string): AssistantControllerHistory {
  return {
    conversationId: chatId, read: () => history.read(chatId), retain: state => history.retain(chatId, state),
    revision: () => history.revision(chatId), receipt: history.receipt, local: text => history.local(chatId, text),
    outcome: messageId => history.outcome(chatId, messageId), refresh: () => history.refresh(chatId),
    observe: history.observe, unsaved: history.unsaved,
  };
}

export type Outstanding = Readonly<{ requestId: number; messageId: string; abort: AbortController; binding: Binding }>;

export interface ControllerContext {
  readonly client: AssistantQueries; readonly history?: AssistantControllerHistory; readonly listeners: Set<() => void>;
  state: AssistantState; binding: Binding; commands: Binding['commands']; screen?: AssistantScreen; subjectRef?: string; origin: AssistantOrigin;
  outstanding?: Outstanding; retired: boolean; chainPreview?: string; conversationId: string;
  sessionRead: number; acceptedSessionRead: number;
}

const emptyState = (): AssistantState => ({ draft: '', messages: [], sequence: 0, turn: { state: 'idle' } });

export function createControllerContext(client: AssistantQueries, binding: Binding, history?: AssistantControllerHistory): ControllerContext {
  return {
    client, history, binding, commands: binding.commands, screen: sentScreen(binding.view), subjectRef: binding.subjectRef,
    origin: originFor(binding.view, binding.subjectRef, binding.runLabel),
    state: history?.read() ?? emptyState(), conversationId: history?.conversationId ?? crypto.randomUUID(),
    listeners: new Set(), retired: false, sessionRead: 0, acceptedSessionRead: 0,
  };
}

export function publish(ctx: ControllerContext, next: AssistantState): void {
  if (ctx.retired) return;
  ctx.state = next;
  ctx.history?.retain(next);
  for (const listener of ctx.listeners) listener();
}

function withoutChainPreview(ctx: ControllerContext): AssistantState {
  const preview = ctx.chainPreview;
  return preview === undefined ? ctx.state : { ...ctx.state, messages: ctx.state.messages.filter(message => message.id !== preview) };
}

export function publishSettled(ctx: ControllerContext, action: AssistantAction): void {
  publish(ctx, assistantReducer({ ...withoutChainPreview(ctx), crossCheck: undefined }, action));
}

export function announceEdit(binding: Binding, editId: string | undefined): void {
  if (editId !== undefined) binding.toast?.({ tone: 'success', title: 'Edit applied', key: editId });
}

export function announceMissingSource(binding: Binding): void {
  binding.toast?.({ tone: 'danger', title: 'Value needs a source' });
}

function chainMessage(chain: NonNullable<AssistantM1ConversationWire['chain']>, origin: AssistantOrigin | undefined): AssistantMessage {
  return { id: `chain-${chain.id}`, role: 'assistant', text: replyText(chain.parts), parts: chain.parts, ...(origin === undefined ? {} : { origin }) };
}

export function withChain(messages: readonly AssistantMessage[], { chain }: AssistantM1ConversationWire, origin?: AssistantOrigin): readonly AssistantMessage[] {
  return chain === undefined ? messages : [...messages, chainMessage(chain, origin)];
}

export function abortTurn(ctx: ControllerContext): void {
  const { outstanding } = ctx;
  if (outstanding === undefined) return;
  publishSettled(ctx, { type: 'uncertain', requestId: outstanding.requestId });
  ctx.chainPreview = undefined;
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
  ctx.retired = true;
  ctx.listeners.clear();
}

async function readSessions(
  ctx: ControllerContext, history: AssistantControllerHistory, signal: AbortSignal | undefined,
): Promise<readonly AssistantSessionView[] | undefined> {
  if (signal === undefined) {
    await history.refresh();
    return history.read()?.sessions ?? [];
  }
  const read = ctx.client.assistantConversation?.bind(ctx.client);
  if (read === undefined) return undefined;
  const id = ctx.conversationId;
  const view = await readWithDeadline(current => read(id, current), 'DASHBOARD_READ_FAILED', undefined, signal);
  return view.id === id ? view.sessions : undefined;
}

function heldSessions(previous: readonly AssistantSessionView[] | undefined, sessions: readonly AssistantSessionView[]): AssistantSessionView[] {
  const held = new Map(previous?.map(session => [session.runId, session]));
  return sessions.map(session => {
    const prior = held.get(session.runId);
    return prior !== undefined && prior.rowRevision > session.rowRevision ? prior : session;
  });
}

export async function refreshSessions(ctx: ControllerContext, signal?: AbortSignal): Promise<readonly AssistantSessionView[] | undefined> {
  const history = ctx.history;
  if (ctx.retired || history === undefined) return undefined;
  const { binding: owner, conversationId: id } = ctx;
  const request = ++ctx.sessionRead;
  let sessions: readonly AssistantSessionView[] | undefined;
  try { sessions = await readSessions(ctx, history, signal); } catch { return; }
  if (sessions === undefined) return undefined;
  if (ctx.retired || signal?.aborted || owner !== ctx.binding || id !== ctx.conversationId || request < ctx.acceptedSessionRead) return undefined;
  ctx.acceptedSessionRead = request;
  const next = heldSessions(ctx.state.sessions, sessions);
  if (canonicalJsonStringify(ctx.state.sessions ?? []) !== canonicalJsonStringify(next)) publish(ctx, { ...ctx.state, sessions: next });
  return next;
}

function applyProgress(ctx: ControllerContext, view: AssistantM1ConversationWire): void {
  const { chain, sessions, crossCheck } = view;
  if (chain === undefined && ctx.chainPreview === undefined && crossCheck === undefined && ctx.state.crossCheck === undefined) return;
  const next = withoutChainPreview(ctx), { turn } = next;
  ctx.chainPreview = chain && `chain-${chain.id}`;
  publish(ctx, { ...next, messages: withChain(next.messages, view, turn.state === 'idle' ? undefined : turn.origin), sessions, crossCheck });
}

export async function refreshProgress(ctx: ControllerContext, signal: AbortSignal, current: () => boolean): Promise<void> {
  if (ctx.client.assistantConversation === undefined) return;
  try {
    const view = await ctx.client.assistantConversation(ctx.conversationId, signal);
    if (!signal.aborted && current()) applyProgress(ctx, view);
  } catch { return; }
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

export function bindController(ctx: ControllerContext, next: Binding): void {
  if (ctx.retired) return;
  ctx.commands = next.commands;
  ctx.screen = sentScreen(next.view);
  ctx.subjectRef = next.subjectRef;
  ctx.origin = originFor(next.view, next.subjectRef, next.runLabel);
  if (sameBinding(next, ctx.binding)) return;
  ctx.binding = next;
  abortTurn(ctx);
  publish(ctx, assistantReducer(ctx.state, { type: 'cancel' }));
}
