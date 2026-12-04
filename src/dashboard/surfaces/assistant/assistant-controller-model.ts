import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import { commandAttemptView } from '../../app/commands/command-outcome.js';
import { AssistantModelPreferenceCommandRequestSchema } from '../../../rules/commands/commands.js';
import { parseCommand } from '../../../rules/commands/parse-command.js';
import { LOCAL_OPERATOR_ACTOR_ID } from '../../../rules/identity/ids.js';
import { systemClock } from '../../../rules/time/clock.js';
import { canonicalJsonStringify } from '../../../rules/validation/canonical-json.js';
import { ASSISTANT_API_KEY_UNAVAILABLE, ChatGptAccountContext, useAssistantAccess, useChatGptAccount } from '../settings/general/chatgpt-account-model.js';
import { useContext, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { AssistantQueries } from '../../client/index.js';
import { readWithDeadline } from '../../client/read-deadline.js';
import type { AssistantDataTarget, AssistantRunWatchEvent, AssistantM1ConversationWire, AssistantM1RespondEnvelope, AssistantReceipt, AssistantSessionView, AssistantStageResult,
  AssistantTurnOperation } from '../../../models/dashboard/assistant.js';
import { TERMINAL_QUEUE_STATUSES } from '../../../models/dashboard/projection.js';
import { ASSISTANT_EFFORT_LABELS, AssistantModelPreferenceSchema, assistantModelLabel, type AssistantModelPreference } from "../../../models/config/assistant-model-preference.js";
import { ASSISTANT_FAILURES, ASSISTANT_MODEL_COMMAND, AssistantModelPreferenceViewSchema, type AssistantModelCatalog, type AssistantModelPreferenceView } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_UNKNOWN_NOTICE, assistantSetupCommand, assistantReducer, type AssistantAction, type AssistantMessage, type AssistantState, type AssistantTurn } from './assistant-model.js';
import { replyText, type SessionStop } from './assistant-reply-parts-model.js';
import { composeCommandRequest } from '../../app/commands/command-dispatch.js';
import { ASSISTANT_UNSAVED_REPLY, restoredState, type AssistantHistory } from './assistant-history-model.js';
import { ERROR_CATALOG, createErrorCatalogFailure, formatErrorCatalogFailure } from '../../../models/failures/error-catalog.js';
import type { useToasts } from "../../ds/ui.js";

type Binding = Readonly<{ authority: unknown; subjectRef?: string;
  commands?: Pick<DashboardCommandBinding, 'executor' | 'scope' | 'feedback'>;
  toast?: ReturnType<typeof useToasts>["toast"];
  preferenceChanged?: (view: AssistantModelPreferenceView, saved: boolean) => void;
  onNavigation?: (target: AssistantDataTarget, conversationId: string) => void;
}>;
const ACCOUNT_NOT_CONNECTED = 'Connect ChatGPT to use the assistant.';
const ACCOUNT_READ_FAILED = 'Relay could not check your ChatGPT account.';
const SESSION_POLL_MS = 500;
const emptyState = (): AssistantState => ({ draft: '', messages: [], sequence: 0, turn: { state: 'idle' } });

type AssistantM1Result = Extract<AssistantM1RespondEnvelope, { kind: 'result' }>['result'];
class AssistantTurnDeliveryUnknown extends Error {
  constructor() { super(ASSISTANT_UNKNOWN_NOTICE); }
}
/** A served reply keeps its parts; no reply is one refusal line. */
export function presentResult(result: AssistantM1Result, requestId: number): AssistantMessage {
  const id = `assistant-${requestId}`;
  return result.state === 'answered' ? { id, role: 'assistant', text: replyText(result.reply.parts), parts: result.reply.parts }
    : { id, role: 'assistant', text: ASSISTANT_FAILURES[result.reason], code: result.reason };
}

/** One served chat: its id, the cached revision a send expects, and where receipts and local outcomes go. */
export interface AssistantControllerHistory {
  readonly conversationId: string;
  read(): AssistantState | undefined;
  retain(state: AssistantState): void;
  revision(): number;
  receipt(receipt: AssistantReceipt): void;
  local(text: string): Promise<void>;
  /** Re-reads the chat's rows and session views. */
  refresh(): Promise<void>;
  /** The stored outcome of one sent turn, read back from the server. */
  outcome(messageId: string): Promise<AssistantMessage | undefined>;
  observe?(view: AssistantM1ConversationWire): boolean;
  unsaved(): void;
}
export function createAssistantController(client: AssistantQueries, initialBinding: Binding, history?: AssistantControllerHistory) {
  let state = history?.read() ?? emptyState(), binding = initialBinding;
  let outstanding: { requestId: number; prompt: string; abort: AbortController; binding: Binding } | undefined;
  let retired = false;
  let chainPreview: string | undefined;
  let lastQueueView: AssistantM1ConversationWire | undefined;
  const pendingNavigation = new Set<string>();
  type Enqueue = Extract<AssistantTurnOperation, { operation: 'enqueue' }>;
  let unresolvedEnqueue: Enqueue | undefined;
  let conversationId = history?.conversationId ?? crypto.randomUUID();
  let sessionRead = 0, acceptedSessionRead = 0;
  const listeners = new Set<() => void>();
  function publish(next: AssistantState) { if (retired) return; state = next; history?.retain(state); for (const listener of listeners) listener(); }
  const withoutChainPreview = () => chainPreview === undefined ? state : { ...state, messages: state.messages.filter(message => message.id !== chainPreview) };
  function abort() {
    if (outstanding !== undefined) {
      publish(assistantReducer({ ...withoutChainPreview(), crossCheck: undefined }, { type: 'uncertain', requestId: outstanding.requestId }));
      chainPreview = undefined;
    }
    outstanding?.abort.abort(); outstanding = undefined;
  }
  /** Session chips carry the served status and Stop; a failed re-read keeps the last views. */
  async function refreshSessions(signal?: AbortSignal): Promise<readonly AssistantSessionView[] | undefined> {
    if (retired || history === undefined) return;
    const owner = binding, id = conversationId, request = ++sessionRead;
    let sessions: readonly AssistantSessionView[];
    try {
      if (signal === undefined) {
        await history.refresh();
        sessions = history.read()?.sessions ?? [];
      } else {
        const read = client.assistantConversation?.bind(client);
        if (read === undefined) return;
        const view = await readWithDeadline(current => read(id, current), 'DASHBOARD_READ_FAILED', undefined, signal);
        if (view.id !== id) return;
        sessions = view.sessions;
      }
    } catch { return; }
    if (retired || signal?.aborted || owner !== binding || id !== conversationId || request < acceptedSessionRead) return;
    acceptedSessionRead = request;
    const previous = new Map(state.sessions?.map(session => [session.runId, session]));
    const next = sessions.map(session => {
      const held = previous.get(session.runId);
      return held !== undefined && held.rowRevision > session.rowRevision ? held : session;
    });
    if (canonicalJsonStringify(state.sessions ?? []) !== canonicalJsonStringify(next)) publish({ ...state, sessions: next });
    return next;
  }
  async function refreshProgress(signal: AbortSignal, current: () => boolean) {
    if (client.assistantConversation === undefined) return;
    try {
      const view = await client.assistantConversation(conversationId, signal);
      if (signal.aborted || !current() || view.chain === undefined && chainPreview === undefined && view.crossCheck === undefined && state.crossCheck === undefined) return;
      const next = withoutChainPreview();
      const chain = view.chain;
      chainPreview = chain === undefined ? undefined : `chain-${chain.id}`;
      const messages = chain === undefined ? next.messages : [...next.messages, {
        id: `chain-${chain.id}`, role: "assistant" as const, text: replyText(chain.parts), parts: chain.parts,
      }];
      publish({ ...next, messages, sessions: view.sessions, crossCheck: view.crossCheck });
    } catch { /* progress remains at the last served snapshot */ }
  }
  async function refreshQueue(signal: AbortSignal, owner = binding): Promise<AssistantM1ConversationWire | undefined> {
    if (retired || client.assistantConversation === undefined || history?.observe === undefined) return undefined;
    const view = await client.assistantConversation(conversationId, signal);
    if (retired || signal.aborted || owner !== binding || view.turnQueue === undefined || !history.observe(view)) return undefined;
    if (outstanding !== undefined) return view;
    if (lastQueueView?.revision !== view.revision || lastQueueView.turnQueue?.revision !== view.turnQueue.revision
      || JSON.stringify([lastQueueView.chain, lastQueueView.sessions, lastQueueView.crossCheck]) !== JSON.stringify([view.chain, view.sessions, view.crossCheck])) {
      const restored = restoredState(view);
      if (restored !== undefined) {
        const chain = view.chain;
        const messages = chain === undefined ? restored.messages : [...restored.messages, { id: `chain-${chain.id}`, role: 'assistant' as const, text: replyText(chain.parts), parts: chain.parts }];
        publish({ ...restored, messages, draft: state.draft, turn: state.turn });
      }
      lastQueueView = view;
    }
    for (const message of view.messages) {
      const record = message.payload.recording;
      if (record.kind !== 'reply' || !pendingNavigation.delete(record.acceptedMessageId)) continue;
      if (record.navigation !== undefined) owner.onNavigation?.(record.navigation, conversationId);
      const edit = message.payload.parts.find(part => 'editId' in part && part.editId !== undefined);
      if (edit && 'editId' in edit && edit.editId !== undefined) owner.toast?.({ tone: 'success', title: 'Edit applied', key: edit.editId });
    }
    for (const message of view.messages) if (message.delivery === 'refused' || message.delivery === 'delivery-unknown') {
      if (pendingNavigation.delete(message.id) && message.code === 'ASSISTANT_VALUE_NEEDS_SOURCE') owner.toast?.({ tone: 'danger', title: 'Value needs a source' });
    }
    return view;
  }
  async function changeQueued(operation: AssistantTurnOperation): Promise<void> {
    if (retired || client.assistantChangeTurn === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
    const owner = binding, signal = new AbortController().signal;
    let result;
    try { result = await client.assistantChangeTurn(operation, signal); }
    catch {
      const readback = await refreshQueue(signal, owner).catch(() => { throw new AssistantTurnDeliveryUnknown(); });
      if (readback !== undefined) {
        const id = operation.operation === 'enqueue' ? operation.request.messageId : operation.messageId;
        const saved = readback.messages.find(row => row.id === id), queued = readback.turnQueue?.items.find(row => row.messageId === id);
        if (operation.operation === 'enqueue' && (saved !== undefined || queued !== undefined)
          || operation.operation === 'edit' && queued?.message === operation.message
          || operation.operation === 'stop' && saved?.code === 'ASSISTANT_CANCELLED'
          || operation.operation === 'remove' && saved === undefined && queued === undefined) return;
      }
      throw new AssistantTurnDeliveryUnknown();
    }
    try { await refreshQueue(signal, owner); } catch { /* The mutation already settled. The next poll refreshes the transcript. */ }
    if (result.state === 'refused') throw new Error(ASSISTANT_FAILURES[result.code]);
  }
  async function enqueue(prompt: string, approvalMode: NonNullable<Enqueue['request']['approvalMode']>, attachments: string[]) {
    if (state.turnQueue === undefined || history === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
    const { subjectRef } = binding;
    const previous = unresolvedEnqueue?.request;
    const operation = previous?.message === prompt && previous.approvalMode === approvalMode && previous.subjectRef === subjectRef
      && JSON.stringify(previous.attachments ?? []) === JSON.stringify(attachments) ? unresolvedEnqueue : undefined;
    const submitted: Enqueue = operation ?? { operation: 'enqueue', expectedQueueRevision: state.turnQueue.revision, request: {
      conversationId, expectedRevision: lastQueueView?.revision ?? history.revision(), messageId: crypto.randomUUID(), message: prompt, approvalMode,
      ...(subjectRef === undefined ? {} : { subjectRef }), ...(attachments.length === 0 ? {} : { attachments }),
    } };
    const id = submitted.request.messageId;
    unresolvedEnqueue = submitted;
    if (operation === undefined) pendingNavigation.add(id);
    try { await changeQueued(submitted); unresolvedEnqueue = undefined; }
    catch (error) {
      if (!(error instanceof AssistantTurnDeliveryUnknown)) { clearEnqueue(id); }
      throw error;
    }
  }
  function clearEnqueue(id: string): void {
    unresolvedEnqueue = undefined;
    pendingNavigation.delete(id);
  }
  const preferenceText = (view: AssistantModelPreferenceView) => `Assistant model: ${assistantModelLabel(view.preference.slug)} (${ASSISTANT_EFFORT_LABELS[view.preference.effort]}).`;
  /** Saves a model and effort through the shared executor; the same path for the chat command and the pickers. */
  async function savePreference(preference: AssistantModelPreference, owner: Binding, signal: AbortSignal, current: () => boolean):
    Promise<{ kind: "saved"; view: AssistantModelPreferenceView } | { kind: "uncertain" } | { kind: "refused"; text: string }> {
    if (client.assistantModelPreference === undefined) return { kind: "refused", text: ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE };
    const view = AssistantModelPreferenceViewSchema.parse(await client.assistantModelPreference(signal));
    const commands = owner.commands;
    if (!current() || commands === undefined || commands.scope.actorId !== LOCAL_OPERATOR_ACTOR_ID || !Object.is(commands.scope.client, client)) {
      return { kind: "refused", text: ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE };
    }
    const command = AssistantModelPreferenceCommandRequestSchema.parse({ commandId: crypto.randomUUID(), requestedAt: systemClock.now().toISOString(),
      requestedBy: LOCAL_OPERATOR_ACTOR_ID, source: 'dashboard-assistant-model-preference', family: "assistant-model-preference", type: "set-assistant-model-preference",
      target: { profileId: view.profileId, epoch: view.epoch, expectedRevision: view.revision }, payload: preference });
    const outcome = await commands.executor.execute(command, { scope: commands.scope, publish: commands.feedback,
      readback: async () => {
        if (!current() || client.assistantModelPreference === undefined) return { state: "mismatch", evidence: 'authority-changed' };
        const actual = AssistantModelPreferenceViewSchema.parse(await client.assistantModelPreference(signal));
        if (!current() || actual.profileId !== view.profileId || actual.epoch !== view.epoch) return { state: "mismatch", evidence: actual };
        return { state: actual.revision === view.revision + 1 && actual.preference.slug === preference.slug
          && actual.preference.effort === preference.effort ? "matched" : "mismatch", evidence: actual };
      } });
    if (commandAttemptView(outcome).view === "unknown") return { kind: "uncertain" };
    if (outcome.kind !== "confirmed") return { kind: "refused", text: outcome.feedback.text };
    const actual = AssistantModelPreferenceViewSchema.parse(outcome.readback);
    if (current()) owner.preferenceChanged?.(actual, true);
    return { kind: "saved", view: actual };
  }
  async function respond({ requestId, prompt, staged, messageId = crypto.randomUUID(), approvalMode = 'ask' }: Exclude<AssistantTurn, { state: 'idle' }>) {
    const request = { requestId, prompt, abort: new AbortController(), binding };
    outstanding = request;
    const current = () => !retired && outstanding === request && !request.abort.signal.aborted && binding === request.binding;
    const progress = new AbortController();
    const progressSignal = AbortSignal.any([request.abort.signal, progress.signal]);
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    const watchProgress = () => {
      if (client.assistantConversation === undefined || progressSignal.aborted || !current()) return;
      progressTimer = setTimeout(() => { void refreshProgress(progressSignal, current).then(watchProgress); }, 500);
    };
    const notifyEdit = (message: AssistantMessage) => {
      const edit = message.parts?.find(part => part.kind === "text" && part.editId !== undefined);
      if (edit?.kind === "text" && edit.editId !== undefined) request.binding.toast?.({ tone: "success", title: "Edit applied", key: edit.editId });
      if (message.code === "ASSISTANT_VALUE_NEEDS_SOURCE") request.binding.toast?.({ tone: "danger", title: "Value needs a source" });
    };
    /** Presents the stored outcome of this send, never a Confirm and never another send; `fallback` when nothing stored can be read. */
    const readBack = async (fallback: AssistantAction) => {
      try {
        const stored = await history?.outcome(messageId);
        if (stored !== undefined && current()) {
          publish(assistantReducer({ ...withoutChainPreview(), crossCheck: undefined }, { type: 'settle', requestId, message: { ...stored, id: 'assistant-' + requestId } }));
          notifyEdit(stored);
          if (stored.parts?.some(part => part.kind === 'session') === true) await refreshSessions();
          return;
        }
      } catch { /* the outcome stays unknown, as the fallback states */ }
      if (current()) publish(assistantReducer({ ...withoutChainPreview(), crossCheck: undefined }, fallback));
    };
    /** Stores the local line first, so its revision is cached before anything (the automatic title) reacts to the published reply. */
    const complete = async (message: string) => {
      if (!current()) return;
      try { await history?.local(message); } catch { /* the line still shows; local() already flags it unsaved */ }
      if (!current()) return;
      publish(assistantReducer(state, { type: "settle", requestId, message: { id: 'assistant-' + requestId, role: 'assistant', text: message } }));
    };
    try {
      if (assistantSetupCommand(prompt) === 'model') {
        const parts = prompt.trim().split(' ');
        const preference = parts.length === 1 ? undefined : AssistantModelPreferenceSchema.safeParse({ slug: parts[1], effort: parts[2] });
        if (parts.length !== 1 && (parts.length !== 3 || preference?.success !== true)) {
          await complete('Use ' + ASSISTANT_MODEL_COMMAND + ' or ' + ASSISTANT_MODEL_COMMAND + ' SLUG EFFORT.'); return;
        }
        if (parts.length === 1) {
          if (client.assistantModelPreference === undefined) { await complete(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE); return; }
          const view = AssistantModelPreferenceViewSchema.parse(await client.assistantModelPreference(request.abort.signal));
          if (!current()) return;
          request.binding.preferenceChanged?.(view, false); await complete(preferenceText(view)); return;
        }
        if (preference?.success !== true) return;
        const saved = await savePreference(preference.data, request.binding, request.abort.signal, current);
        if (!current()) return;
        if (saved.kind === "uncertain") { publish(assistantReducer(state, { type: "uncertain", requestId })); return; }
        await complete(saved.kind === "saved" ? preferenceText(saved.view) : saved.text);
        return;
      }
      watchProgress();
      const envelope = await client.assistantRespond({ conversationId, expectedRevision: history?.revision() ?? 1, messageId, approvalMode,
        message: prompt, ...(binding.subjectRef === undefined ? {} : { subjectRef: binding.subjectRef }), ...(staged?.length ? { attachments: [...staged] } : {}) }, request.abort.signal);
      if (envelope.receipt !== undefined) history?.receipt(envelope.receipt);
      if (!current()) return;
      const message: AssistantMessage = envelope.kind === 'result' ? presentResult(envelope.result, requestId)
        : { id: 'assistant-' + requestId, role: 'assistant', text: ASSISTANT_UNSAVED_REPLY };
      if (envelope.kind === 'delivery' || (envelope.result.state === 'no-reply' && envelope.result.reason === 'ASSISTANT_USAGE_LIMIT' && envelope.receipt !== undefined)) {
        return await readBack({ type: 'settle', requestId, message });
      }
      notifyEdit(message);
      publish(assistantReducer({ ...withoutChainPreview(), crossCheck: undefined }, { type: "settle", requestId, message }));
      if (envelope.result.state === 'answered' && envelope.result.reply.navigation !== undefined) {
        request.binding.onNavigation?.(envelope.result.reply.navigation, envelope.result.reply.acceptedTurn.conversationId);
      }
      if (message.parts?.some(part => part.kind === 'session') === true) void refreshSessions();
    } catch {
      if (current()) {
        // Recover the served result by message ID before offering to resend that same accepted message.
        await readBack(assistantSetupCommand(prompt) === undefined ? { type: "fail", requestId } : { type: "uncertain", requestId });
      }
    } finally {
      progress.abort(); clearTimeout(progressTimer);
      if (outstanding === request) { outstanding = undefined; chainPreview = undefined; }
    }
  }
  return Object.freeze({
    snapshot: () => state,
    subscribe(listener: () => void) { if (retired) return () => {}; listeners.add(listener); return () => { listeners.delete(listener); }; },
    abort,
    refreshQueue,
    enqueue,
    editQueued(messageId: string, message: string) {
      return changeQueued({ operation: 'edit', conversationId, messageId, message, expectedQueueRevision: state.turnQueue?.revision ?? 0 });
    },
    removeQueued(messageId: string) {
      return changeQueued({ operation: 'remove', conversationId, messageId, expectedQueueRevision: state.turnQueue?.revision ?? 0 })
        .then(() => { pendingNavigation.delete(messageId); });
    },
    stopTurn(messageId: string) { return changeQueued({ operation: 'stop', conversationId, messageId }); },
    restoreProgress(signal: AbortSignal) {
      const owner = binding;
      return refreshProgress(signal, () => !retired && binding === owner && outstanding === undefined);
    },
    refreshSessions,
    retire() {
      if (retired) return;
      abort();
      retired = true; listeners.clear();
    },
    /** A session chip's Stop: the run's own served Cancel through the command executor, then a re-read of the chip. */
    async stop(stop: SessionStop) {
      if (retired || binding.commands === undefined) return;
      // The chip's cached Cancel may be a revision behind (queued to running); take the run's current Stop, or none when it no longer offers one.
      await refreshSessions();
      const commands = binding.commands, fresh = state.sessions?.find(session => session.runId === stop.runId)?.stop ?? null;
      if (retired || commands === undefined || fresh === null) return;
      const composed = composeCommandRequest(fresh.descriptor, { runId: fresh.runId, expectedVersion: fresh.descriptor.expectedVersion },
        { actorId: commands.scope.actorId, source: 'queue' });
      if (composed.state === 'refused') {
        commands.feedback({ kind: 'failed', commandId: '', cause: composed.reason, feedback: formatErrorCatalogFailure(createErrorCatalogFailure('COMMAND_REFUSED', {})) });
        return;
      }
      const before = state.sessions?.find(session => session.runId === stop.runId);
      const outcome = await commands.executor.execute(parseCommand(composed.request), { scope: commands.scope, publish: commands.feedback,
        // The chip re-read proves the Cancel: the served row moved on or no longer offers Stop.
        readback: async (_request, reply) => {
          await refreshSessions();
          const after = state.sessions?.find(session => session.runId === stop.runId);
          const applied = "state" in reply && (reply.state === "applied" || reply.state === "already-applied");
          return { state: applied && (after === undefined || after.stop === null || after.rowRevision !== before?.rowRevision) ? "matched" : "mismatch", evidence: after ?? null };
        } });
      // A conflict or refusal leaves the chip showing what the run is doing now.
      if (outcome.kind !== 'confirmed') await refreshSessions();
    },
    /** Stages one picked file under this chat so a later send can name it; nothing reaches the model before then. */
    async stage(file: Readonly<{ name: string; mediaType: string; bytes: Uint8Array }>): Promise<AssistantStageResult> {
      if (client.assistantStageAttachment === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_UNAVAILABLE);
      return client.assistantStageAttachment(conversationId, file);
    },
    /** A picker choice: saved without a chat turn; command feedback reports a refusal, an unknown result or a failed read before dispatch. */
    async choose(preference: AssistantModelPreference) {
      if (retired) return;
      const owner = binding, signal = new AbortController().signal;
      const current = () => !retired && binding === owner;
      try { await savePreference(preference, owner, signal, current); }
      catch (cause) {
        if (current()) owner.commands?.feedback({ kind: 'failed', commandId: '', cause,
          feedback: formatErrorCatalogFailure(createErrorCatalogFailure('COMMAND_DISPATCH_FAILED', {})) });
      }
    },
    bind(next: Binding) {
      if (retired) return;
      if (next.authority === binding.authority && next.subjectRef === binding.subjectRef && next.commands?.scope === binding.commands?.scope && next.commands?.executor === binding.commands?.executor
        && next.commands?.feedback === binding.commands?.feedback && next.toast === binding.toast && next.preferenceChanged === binding.preferenceChanged
        && next.onNavigation === binding.onNavigation) return;
      binding = next; abort();
      publish(assistantReducer(state, { type: 'cancel' }));
    },
    action(action: AssistantAction) {
      if (retired) return;
      if (action.type === 'settle' || action.type === 'fail' || action.type === 'uncertain') return;
      if (action.type === 'new-chat') conversationId = crypto.randomUUID();
      if (action.type === 'new-chat' || action.type === 'cancel') abort();
      const previous = state;
      publish(assistantReducer(state, action.type === 'send' ? { ...action, messageId: action.messageId ?? crypto.randomUUID() } : action));
      if (state !== previous && state.turn.state === 'waiting' && (action.type === 'send' || action.type === 'retry')) void respond(state.turn);
    },
  });
}

const WATCH_POLL_MS = 15_000;
const WATCH_LINES = { finished: 'Open the chat for the run.', failed: 'Open the chat for the run.', 'needs-you': 'It waits for you. Open the chat for the run.' } as const;
/** One toast per watch event: finished and failed clear themselves, needs-you stays until clicked. */
export function watchToast(event: AssistantRunWatchEvent): Parameters<NonNullable<Binding["toast"]>>[0] {
  return { tone: event.state === 'finished' ? 'success' : event.state === 'failed' ? 'danger' : 'warning', title: event.title, description: WATCH_LINES[event.state],
    key: event.id, ...(event.state === 'needs-you' ? { sticky: true } : {}) };
}
export function useAssistantController(client: AssistantQueries, authority: unknown, subjectRef?: string, shellMounted = true, chatId = "default", commands?: DashboardCommandBinding, options?: { history?: AssistantHistory; preferenceChanged?: Binding["preferenceChanged"]; readModels?: boolean; toast?: Binding["toast"]; onNavigation?: Binding["onNavigation"] }) {
  const { history, preferenceChanged, readModels = true, toast, onNavigation } = options ?? {};
  const accountPort = useContext(ChatGptAccountContext);
  const account = useChatGptAccount(accountPort);
  const access = useAssistantAccess(accountPort);
  const usingApiKey = access?.mode === 'api-key';
  const accountBinding = usingApiKey ? access : account;
  const readChecking = () => accountPort.getAssistantAccess?.()?.mode !== 'api-key' && (accountPort.getChecking?.() ?? false);
  const checking = useSyncExternalStore(accountPort.subscribe, readChecking, readChecking);
  const bindingAuthority = useMemo(() => ({ authority, account: accountBinding, shellMounted, commandScope: commands?.scope, commandExecutor: commands?.executor, commandFeedback: commands?.feedback }), [authority, accountBinding, shellMounted, commands?.scope, commands?.executor, commands?.feedback]);
  const sessions = useMemo(() => ({ client, history, controllers: new Map<string, ReturnType<typeof createAssistantController>>() }), [client, history]);
  const controllers = sessions.controllers;
  const controller = useMemo(() => {
    let current = controllers.get(chatId);
    if (!current) { current = createAssistantController(sessions.client, { authority: undefined }, history === undefined || !history.has(chatId) ? undefined : { conversationId: chatId, read: () => history.read(chatId), retain: state => { history.retain(chatId, state); },
      revision: () => history.revision(chatId), receipt: receipt => { history.receipt(receipt); }, local: text => history.local(chatId, text), outcome: messageId => history.outcome(chatId, messageId),
      refresh: () => history.refresh(chatId), observe: history.observe, unsaved: () => { history.unsaved(); } }); controllers.set(chatId, current); }
    return current;
  }, [controllers, sessions, chatId, history]);
  useLayoutEffect(() => {
    for (const current of controllers.values()) current.bind({ authority: bindingAuthority, ...(subjectRef === undefined ? {} : { subjectRef }), commands, preferenceChanged, toast, onNavigation });
  }, [controller, controllers, bindingAuthority, subjectRef, commands, accountPort, preferenceChanged, toast, onNavigation]);
  useEffect(() => () => { if (controller.snapshot().turn.state === 'waiting') controller.action({ type: 'cancel' }); else controller.abort(); }, [controller]);
  useEffect(() => {
    if (history === undefined || !controller.snapshot().restored || controller.snapshot().turnQueue !== undefined) return;
    const request = new AbortController();
    void controller.restoreProgress(request.signal);
    return () => request.abort();
  }, [controller, history]);
  useEffect(() => () => { for (const current of controllers.values()) current.abort(); }, [controllers]);
  useEffect(() => {
    if (history === undefined || toast === undefined) return;
    const stop = history.onWatch(events => { for (const event of events) toast(watchToast(event)); });
    const timer = setInterval(() => { void history.poll(); }, WATCH_POLL_MS);
    return () => { stop(); clearInterval(timer); };
  }, [history, toast]);
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const sessionIds = state.messages.flatMap(message => message.parts?.flatMap(part => part.kind === 'session' ? [part.runId] : []) ?? []).join(',');
  useEffect(() => {
    if (history === undefined || client.assistantConversation === undefined || sessionIds === '') return;
    const runIds = new Set(sessionIds.split(','));
    const shown = controller.snapshot().sessions?.filter(view => runIds.has(view.runId));
    if (shown?.length === runIds.size && shown.every(view => TERMINAL_QUEUE_STATUSES.has(view.state))) return;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, incompleteReads = 0;
    const update = async () => {
      const views = await controller.refreshSessions(request.signal);
      if (request.signal.aborted) return;
      const sessions = views?.filter(view => runIds.has(view.runId));
      const live = sessions?.some(view => !TERMINAL_QUEUE_STATUSES.has(view.state));
      // A projection can briefly omit a changing row; a removed run must not keep a historical chat polling.
      if (views === undefined || live === true || (sessions?.length ?? 0) < runIds.size && incompleteReads++ < 2) {
        timer = setTimeout(() => { void update(); }, SESSION_POLL_MS);
      }
    };
    void update();
    return () => { request.abort(); clearTimeout(timer); };
  }, [client, controller, history, sessionIds]);
  const servedQueue = state.turnQueue !== undefined && client.assistantChangeTurn !== undefined;
  const queueBusy = state.turnQueue?.activeId != null || (state.turnQueue?.items.length ?? 0) > 0;
  useEffect(() => {
    if (!readModels || !servedQueue) return;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const scheduleNext = () => {
        if (!request.signal.aborted) timer = setTimeout(tick, queueBusy ? 500 : 2000);
      };
      void controller.refreshQueue(request.signal).then(scheduleNext, scheduleNext);
    };
    tick();
    return () => { request.abort(); clearTimeout(timer); };
  }, [controller, queueBusy, readModels, servedQueue]);
  const resource = accountPort.mode === 'live' ? accountPort.getResource?.() : undefined;
  // An unreadable usage meter is not a sign-in failure; a turn that gets no reply is the failure signal.
  const usageUnread = resource !== undefined && 'code' in resource && resource.code === 'CHATGPT_USAGE_UNAVAILABLE';
  const accountAvailable = accountPort.mode === 'live' && !checking && (usingApiKey ? access.apiKeyAvailable : account.state === 'connected' && account.planUsage === 'enabled' || usageUnread);
  const accountFailure = resource !== undefined && 'code' in resource ? resource.code === 'CHATGPT_AUTH_UNAVAILABLE' ? ACCOUNT_READ_FAILED : ERROR_CATALOG[resource.code].text : undefined;
  const accountReadFailed = account.state === 'unavailable' && accountPort.refresh !== undefined;
  const [catalog, setCatalog] = useState<{ account: typeof accountBinding; models: AssistantModelCatalog['models'] }>();
  // A list belongs to the account snapshot it was read for and is withdrawn while a check runs; the next account shows none until its own is read.
  const models = !checking && catalog?.account === accountBinding ? catalog?.models : undefined;
  useEffect(() => {
    const client = sessions.client;
    if (!readModels || !accountAvailable || client.assistantModels === undefined) return;
    const request = new AbortController();
    client.assistantModels(request.signal).then(({ models }) => { if (!request.signal.aborted) setCatalog({ account: accountBinding, models }); }, () => { if (!request.signal.aborted) setCatalog(undefined); });
    return () => request.abort();
  }, [readModels, accountAvailable, accountBinding, sessions.client]);
  const onAction = (action: AssistantAction) => {
    if (!readChecking() || action.type !== 'send' && action.type !== 'retry') controller.action(action);
  };
  return { state, canCompose: accountAvailable, models, chooseModel: (preference: AssistantModelPreference) => readChecking() ? Promise.resolve() : controller.choose(preference), authorityKey: bindingAuthority, forgetSession: (id: string) => { controllers.get(id)?.retire(); controllers.delete(id); }, onAction, stageAttachment: controller.stage, stop: controller.stop,
    queue: servedQueue ? { enqueue: controller.enqueue, editQueued: controller.editQueued, removeQueued: controller.removeQueued, stopTurn: controller.stopTurn } : undefined,
    accountAvailable,
    accountAction: (usingApiKey ? 'settings' : checking || account.state === 'loading' ? undefined : accountReadFailed ? 'retry' : account.state === 'connected' || account.state === 'unavailable' || account.state === 'signing-in' ? 'settings' : 'sign-in'),
    accountRetry: () => { void accountPort.refresh?.(); },
    accountHeading: usingApiKey ? 'Assistant API key unavailable' : account.state === 'connected' ? 'ChatGPT plan usage unavailable' : 'ChatGPT connection unavailable',
    accountNotice: usingApiKey ? ASSISTANT_API_KEY_UNAVAILABLE : accountFailure ?? (account.state === 'loading' ? 'Loading ChatGPT account…' : account.state === 'signing-in' ? 'Finish signing in to ChatGPT in your browser.' : account.state === 'connected' ? account.planUsage === 'limit-reached' ? ASSISTANT_FAILURES.ASSISTANT_USAGE_LIMIT : ASSISTANT_FAILURES.ASSISTANT_PLAN_DISABLED : account.state === 'signed-out' ? ACCOUNT_NOT_CONNECTED : account.state === 'unavailable' ? ACCOUNT_READ_FAILED : ASSISTANT_FAILURES.ASSISTANT_ACCOUNT_EXPIRED) };
}
