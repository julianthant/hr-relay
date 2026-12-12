import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import type { AssistantQueries } from '../../client/index.js';
import { readWithDeadline } from '../../client/read-deadline.js';
import { canonicalJsonStringify } from '../../../rules/validation/canonical-json.js';
import type { AssistantDataTarget, AssistantM1ConversationWire, AssistantReceipt, AssistantSessionView, AssistantTurnOperation } from '../../../models/dashboard/assistant.js';
import type { AssistantModelPreferenceView } from '../../../models/dashboard/assistant.js';
import { assistantReducer, type AssistantMessage, type AssistantState } from './assistant-model.js';
import { replyText } from './assistant-reply-parts-model.js';
import type { useToasts } from "../../ds/ui.js";

export type Binding = Readonly<{ authority: unknown; subjectRef?: string;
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

export type Enqueue = Extract<AssistantTurnOperation, { operation: 'enqueue' }>;
export type Outstanding = Readonly<{ requestId: number; prompt: string; abort: AbortController; binding: Binding }>;

export interface ControllerContext {
  readonly client: AssistantQueries;
  readonly history?: AssistantControllerHistory;
  readonly pendingNavigation: Set<string>;
  readonly listeners: Set<() => void>;
  state: AssistantState;
  binding: Binding;
  outstanding?: Outstanding;
  retired: boolean;
  chainPreview?: string;
  lastQueueView?: AssistantM1ConversationWire;
  unresolvedEnqueue?: Enqueue;
  conversationId: string;
  sessionRead: number;
  acceptedSessionRead: number;
}

const emptyState = (): AssistantState => ({ draft: '', messages: [], sequence: 0, turn: { state: 'idle' } });

export function createControllerContext(client: AssistantQueries, binding: Binding, history?: AssistantControllerHistory): ControllerContext {
  return { client, history, binding, state: history?.read() ?? emptyState(), conversationId: history?.conversationId ?? crypto.randomUUID(),
    pendingNavigation: new Set(), listeners: new Set(), retired: false, sessionRead: 0, acceptedSessionRead: 0 };
}

export function publish(ctx: ControllerContext, next: AssistantState): void {
  if (ctx.retired) return;
  ctx.state = next; ctx.history?.retain(next);
  for (const listener of ctx.listeners) listener();
}

export function withoutChainPreview(ctx: ControllerContext): AssistantState {
  const preview = ctx.chainPreview;
  return preview === undefined ? ctx.state : { ...ctx.state, messages: ctx.state.messages.filter(message => message.id !== preview) };
}

export function chainMessage(chain: NonNullable<AssistantM1ConversationWire['chain']>): AssistantMessage {
  return { id: `chain-${chain.id}`, role: 'assistant', text: replyText(chain.parts), parts: chain.parts };
}

export function abortTurn(ctx: ControllerContext): void {
  if (ctx.outstanding !== undefined) {
    publish(ctx, assistantReducer({ ...withoutChainPreview(ctx), crossCheck: undefined }, { type: 'uncertain', requestId: ctx.outstanding.requestId }));
    ctx.chainPreview = undefined;
  }
  ctx.outstanding?.abort.abort(); ctx.outstanding = undefined;
}

export function subscribe(ctx: ControllerContext, listener: () => void): () => void {
  if (ctx.retired) return () => {};
  ctx.listeners.add(listener);
  return () => { ctx.listeners.delete(listener); };
}

export function retire(ctx: ControllerContext): void {
  if (ctx.retired) return;
  abortTurn(ctx);
  ctx.retired = true; ctx.listeners.clear();
}

async function readSessions(ctx: ControllerContext, history: AssistantControllerHistory, signal: AbortSignal | undefined): Promise<readonly AssistantSessionView[] | undefined> {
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
  const owner = ctx.binding, id = ctx.conversationId, request = ++ctx.sessionRead;
  let sessions: readonly AssistantSessionView[] | undefined;
  try { sessions = await readSessions(ctx, history, signal); } catch { return undefined; }
  if (sessions === undefined) return undefined;
  if (ctx.retired || signal?.aborted || owner !== ctx.binding || id !== ctx.conversationId || request < ctx.acceptedSessionRead) return undefined;
  ctx.acceptedSessionRead = request;
  const next = heldSessions(ctx.state.sessions, sessions);
  if (canonicalJsonStringify(ctx.state.sessions ?? []) !== canonicalJsonStringify(next)) publish(ctx, { ...ctx.state, sessions: next });
  return next;
}

function applyProgress(ctx: ControllerContext, view: AssistantM1ConversationWire): void {
  if (view.chain === undefined && ctx.chainPreview === undefined && view.crossCheck === undefined && ctx.state.crossCheck === undefined) return;
  const next = withoutChainPreview(ctx);
  const chain = view.chain;
  ctx.chainPreview = chain === undefined ? undefined : `chain-${chain.id}`;
  const messages = chain === undefined ? next.messages : [...next.messages, chainMessage(chain)];
  publish(ctx, { ...next, messages, sessions: view.sessions, crossCheck: view.crossCheck });
}

export async function refreshProgress(ctx: ControllerContext, signal: AbortSignal, current: () => boolean): Promise<void> {
  if (ctx.client.assistantConversation === undefined) return;
  try {
    const view = await ctx.client.assistantConversation(ctx.conversationId, signal);
    if (!signal.aborted && current()) applyProgress(ctx, view);
  } catch { return; }
}

function sameBinding(next: Binding, binding: Binding): boolean {
  return next.authority === binding.authority && next.subjectRef === binding.subjectRef && next.commands?.scope === binding.commands?.scope
    && next.commands?.executor === binding.commands?.executor && next.commands?.feedback === binding.commands?.feedback && next.toast === binding.toast
    && next.preferenceChanged === binding.preferenceChanged && next.onNavigation === binding.onNavigation;
}

export function bindController(ctx: ControllerContext, next: Binding): void {
  if (ctx.retired || sameBinding(next, ctx.binding)) return;
  ctx.binding = next; abortTurn(ctx);
  publish(ctx, assistantReducer(ctx.state, { type: 'cancel' }));
}
