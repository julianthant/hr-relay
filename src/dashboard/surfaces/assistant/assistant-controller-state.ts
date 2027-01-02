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
import { replyText } from './assistant-reply-parts-model.js';
import { withStartedRuns } from './assistant-transcript-model.js';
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
  observe?(view: AssistantM1ConversationWire, started?: number): boolean;
  displayedTurn?(view: AssistantM1ConversationWire, origins: ReadonlyMap<string, AssistantOrigin>): void;
  detailVersion?(): number;
  reconciled?(): AssistantM1ConversationWire | undefined;
  unsaved(): void;
}

export function historyFor(history: AssistantHistory, chatId: string): AssistantControllerHistory {
  return {
    conversationId: chatId, read: () => history.read(chatId), retain: state => history.retain(chatId, state),
    revision: () => history.revision(chatId), receipt: history.receipt, local: text => history.local(chatId, text),
    outcome: messageId => history.outcome(chatId, messageId), refresh: () => history.refresh(chatId),
    observe: history.observe, displayedTurn: history.displayedTurn, detailVersion: history.detailVersion, reconciled: () => history.reconciled(chatId), unsaved: history.unsaved,
  };
}

export type Outstanding = Readonly<{ requestId: number; messageId: string; abort: AbortController; binding: Binding; onReceived?: (() => void) | undefined }>;

export interface ControllerContext {
  readonly client: AssistantQueries; readonly history?: AssistantControllerHistory; readonly listeners: Set<() => void>;
  state: AssistantState; binding: Binding; commands: Binding['commands']; screen?: AssistantScreen; subjectRef?: string; origin: AssistantOrigin;
  outstanding?: Outstanding; retired: boolean; chainPreview?: string; conversationId: string;
  progressOpen: boolean; progressChanged?: (() => void) | undefined; restoringProgress?: AbortController | undefined;
}

const emptyState = (): AssistantState => ({ draft: '', messages: [], sequence: 0, turn: { state: 'idle' } });

export function createControllerContext(client: AssistantQueries, binding: Binding, history?: AssistantControllerHistory): ControllerContext {
  return {
    client, history, binding, commands: binding.commands, screen: sentScreen(binding.view), subjectRef: binding.subjectRef,
    origin: originFor(binding.view, binding.subjectRef, binding.runLabel),
    state: history?.read() ?? emptyState(), conversationId: history?.conversationId ?? crypto.randomUUID(),
    listeners: new Set(), retired: false, progressOpen: true,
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

export function publish(ctx: ControllerContext, next: AssistantState, retain = true): void {
  if (ctx.retired) return;
  ctx.state = next === ctx.state ? next : keepShown(ctx.state, next);
  if (retain) ctx.history?.retain(next);
  notify(ctx);
}

function notify(ctx: ControllerContext): void {
  for (const listener of ctx.listeners) listener();
}

function withoutChainPreview(ctx: ControllerContext): AssistantState {
  const preview = ctx.chainPreview;
  return preview === undefined ? ctx.state : { ...ctx.state, messages: ctx.state.messages.filter(message => message.id !== preview) };
}

export function publishSettled(ctx: ControllerContext, action: AssistantAction): void {
  publish(ctx, assistantReducer(withoutChainPreview(ctx), action));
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
  return chain === undefined ? messages : withStartedRuns([...messages, chainMessage(chain, origin)]);
}

export function abortTurn(ctx: ControllerContext): void {
  ctx.restoringProgress?.abort();
  const { outstanding } = ctx;
  if (outstanding === undefined) return;
  ctx.outstanding = undefined;
  outstanding.abort.abort();
  publishSettled(ctx, { type: 'uncertain', requestId: outstanding.requestId });
  ctx.chainPreview = undefined;
}

export function finishTurn(ctx: ControllerContext, request: Outstanding): void {
  if (ctx.outstanding !== request) return;
  ctx.outstanding = undefined;
  ctx.chainPreview = undefined;
  notify(ctx);
}

export function subscribe(ctx: ControllerContext, listener: () => void): () => void {
  if (ctx.retired) return () => {};
  ctx.listeners.add(listener);
  return () => { ctx.listeners.delete(listener); };
}

export function retire(ctx: ControllerContext): void {
  if (ctx.retired) return;
  ctx.listeners.clear();
  abortTurn(ctx);
  ctx.retired = true;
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
  if (chain === undefined && ctx.chainPreview === undefined) return;
  const next = withoutChainPreview(ctx), { turn } = next;
  ctx.chainPreview = chain && `chain-${chain.id}`;
  publish(ctx, { ...next, messages: withChain(next.messages, view, turn.state === 'idle' ? undefined : turn.origin), sessions });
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
