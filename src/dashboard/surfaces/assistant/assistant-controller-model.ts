import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { AssistantQueries } from '../../client/index.js';
import type { AssistantRunWatchEvent, AssistantModelCatalog } from '../../../models/dashboard/assistant.js';
import { TERMINAL_QUEUE_STATUSES } from '../../../models/dashboard/projection.js';
import type { AssistantModelPreference } from "../../../models/config/assistant-model-preference.js";
import type { AssistantAction, AssistantState } from './assistant-model.js';
import type { SessionStop } from './assistant-reply-parts-model.js';
import type { AssistantHistory } from './assistant-history-model.js';
import { abortTurn, bindController, createControllerContext, refreshProgress, refreshSessions, retire, subscribe, type AssistantControllerHistory, type Binding } from './assistant-controller-state.js';
import { changeQueued, enqueue, refreshQueue } from './assistant-turn-queue-model.js';
import { choosePreference, stageAttachment, stopSession } from './assistant-controller-commands.js';
import { controllerAction, type ProgressTimer } from './assistant-respond-model.js';
import { accountPresentation, useAccountAccess, type AccountAccess } from './assistant-account-model.js';

const SESSION_POLL_MS = 500;
const PROGRESS_POLL_MS = 500;
const WATCH_POLL_MS = 15_000;
const progressTimer: ProgressTimer = run => setTimeout(run, PROGRESS_POLL_MS);

export function createAssistantController(client: AssistantQueries, initialBinding: Binding, history?: AssistantControllerHistory) {
  const ctx = createControllerContext(client, initialBinding, history);
  return Object.freeze({
    snapshot: () => ctx.state,
    subscribe: (listener: () => void) => subscribe(ctx, listener),
    abort: () => abortTurn(ctx),
    refreshQueue: (signal: AbortSignal, owner?: Binding) => refreshQueue(ctx, signal, owner),
    enqueue: (prompt: string, approvalMode: Parameters<typeof enqueue>[1]['approvalMode'], attachments: string[]) => enqueue(ctx, { prompt, approvalMode, attachments }),
    editQueued: (messageId: string, message: string) => changeQueued(ctx, { operation: 'edit', conversationId: ctx.conversationId, messageId, message, expectedQueueRevision: ctx.state.turnQueue?.revision ?? 0 }),
    removeQueued: (messageId: string) => changeQueued(ctx, { operation: 'remove', conversationId: ctx.conversationId, messageId, expectedQueueRevision: ctx.state.turnQueue?.revision ?? 0 })
      .then(() => { ctx.pendingNavigation.delete(messageId); }),
    stopTurn: (messageId: string) => changeQueued(ctx, { operation: 'stop', conversationId: ctx.conversationId, messageId }),
    restoreProgress(signal: AbortSignal) {
      const owner = ctx.binding;
      return refreshProgress(ctx, signal, () => !ctx.retired && ctx.binding === owner && ctx.outstanding === undefined);
    },
    refreshSessions: (signal?: AbortSignal) => refreshSessions(ctx, signal),
    retire: () => retire(ctx),
    stop: (stop: SessionStop) => stopSession(ctx, stop),
    stage: (file: Parameters<typeof stageAttachment>[1]) => stageAttachment(ctx, file),
    choose: (preference: AssistantModelPreference) => choosePreference(ctx, preference),
    bind: (next: Binding) => bindController(ctx, next),
    action: (action: AssistantAction) => controllerAction(ctx, action, progressTimer),
  });
}
type Controller = ReturnType<typeof createAssistantController>;

const WATCH_LINES = { finished: 'Open the chat for the run.', failed: 'Open the chat for the run.', 'needs-you': 'It waits for you. Open the chat for the run.' } as const;
export function watchToast(event: AssistantRunWatchEvent): Parameters<NonNullable<Binding["toast"]>>[0] {
  return { tone: event.state === 'finished' ? 'success' : event.state === 'failed' ? 'danger' : 'warning', title: event.title, description: WATCH_LINES[event.state],
    key: event.id, ...(event.state === 'needs-you' ? { sticky: true } : {}) };
}

function historyFor(history: AssistantHistory, chatId: string): AssistantControllerHistory {
  return { conversationId: chatId, read: () => history.read(chatId), retain: state => { history.retain(chatId, state); },
    revision: () => history.revision(chatId), receipt: receipt => { history.receipt(receipt); }, local: text => history.local(chatId, text), outcome: messageId => history.outcome(chatId, messageId),
    refresh: () => history.refresh(chatId), observe: history.observe, unsaved: () => { history.unsaved(); } };
}

function useChatController(client: AssistantQueries, history: AssistantHistory | undefined, chatId: string) {
  const sessions = useMemo(() => ({ client, history, controllers: new Map<string, Controller>() }), [client, history]);
  const controllers = sessions.controllers;
  const controller = useMemo(() => {
    let current = controllers.get(chatId);
    if (!current) {
      current = createAssistantController(sessions.client, { authority: undefined }, history === undefined || !history.has(chatId) ? undefined : historyFor(history, chatId));
      controllers.set(chatId, current);
    }
    return current;
  }, [controllers, sessions, chatId, history]);
  return { controller, controllers, servedClient: sessions.client };
}

type BindingInput = Readonly<{ bindingAuthority: object; subjectRef?: string; commands?: DashboardCommandBinding; preferenceChanged?: Binding["preferenceChanged"];
  toast?: Binding["toast"]; onNavigation?: Binding["onNavigation"]; accountPort: AccountAccess["accountPort"] }>;

function useControllerBinding(controller: Controller, controllers: Map<string, Controller>, input: BindingInput): void {
  const { bindingAuthority, subjectRef, commands, preferenceChanged, toast, onNavigation, accountPort } = input;
  useLayoutEffect(() => {
    for (const current of controllers.values()) current.bind({ authority: bindingAuthority, ...(subjectRef === undefined ? {} : { subjectRef }), commands, preferenceChanged, toast, onNavigation });
  }, [controller, controllers, bindingAuthority, subjectRef, commands, accountPort, preferenceChanged, toast, onNavigation]);
}

function useControllerLifecycle(controller: Controller, controllers: Map<string, Controller>, history: AssistantHistory | undefined): void {
  useEffect(() => () => { if (controller.snapshot().turn.state === 'waiting') controller.action({ type: 'cancel' }); else controller.abort(); }, [controller]);
  useEffect(() => {
    if (history === undefined || !controller.snapshot().restored || controller.snapshot().turnQueue !== undefined) return;
    const request = new AbortController();
    void controller.restoreProgress(request.signal);
    return () => request.abort();
  }, [controller, history]);
  useEffect(() => () => { for (const current of controllers.values()) current.abort(); }, [controllers]);
}

function useRunWatch(history: AssistantHistory | undefined, toast: Binding["toast"]): void {
  useEffect(() => {
    if (history === undefined || toast === undefined) return;
    const stop = history.onWatch(events => { for (const event of events) toast(watchToast(event)); });
    const timer = setInterval(() => { void history.poll(); }, WATCH_POLL_MS);
    return () => { stop(); clearInterval(timer); };
  }, [history, toast]);
}

function sessionRunIds(state: AssistantState): string {
  return state.messages.flatMap(message => message.parts?.flatMap(part => part.kind === 'session' ? [part.runId] : []) ?? []).join(',');
}

function pollSessions(controller: Controller, runIds: ReadonlySet<string>): () => void {
  const request = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined, incompleteReads = 0;
  const update = async () => {
    const views = await controller.refreshSessions(request.signal);
    if (request.signal.aborted) return;
    const sessions = views?.filter(view => runIds.has(view.runId));
    const live = sessions?.some(view => !TERMINAL_QUEUE_STATUSES.has(view.state));
    if (views === undefined || live === true || (sessions?.length ?? 0) < runIds.size && incompleteReads++ < 2) {
      timer = setTimeout(() => { void update(); }, SESSION_POLL_MS);
    }
  };
  void update();
  return () => { request.abort(); clearTimeout(timer); };
}

function useSessionPolling(client: AssistantQueries, controller: Controller, history: AssistantHistory | undefined, sessionIds: string): void {
  useEffect(() => {
    if (history === undefined || client.assistantConversation === undefined || sessionIds === '') return;
    const runIds = new Set(sessionIds.split(','));
    const shown = controller.snapshot().sessions?.filter(view => runIds.has(view.runId));
    if (shown?.length === runIds.size && shown.every(view => TERMINAL_QUEUE_STATUSES.has(view.state))) return;
    return pollSessions(controller, runIds);
  }, [client, controller, history, sessionIds]);
}

function useQueuePolling(controller: Controller, readModels: boolean, servedQueue: boolean, queueBusy: boolean): void {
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
}

function useModelCatalog(client: AssistantQueries, readModels: boolean, accountAvailable: boolean, { accountBinding, checking }: AccountAccess) {
  const [catalog, setCatalog] = useState<{ account: typeof accountBinding; models: AssistantModelCatalog['models'] }>();
  const models = !checking && catalog?.account === accountBinding ? catalog?.models : undefined;
  useEffect(() => {
    if (!readModels || !accountAvailable || client.assistantModels === undefined) return;
    const request = new AbortController();
    client.assistantModels(request.signal).then(({ models }) => { if (!request.signal.aborted) setCatalog({ account: accountBinding, models }); }, () => { if (!request.signal.aborted) setCatalog(undefined); });
    return () => request.abort();
  }, [readModels, accountAvailable, accountBinding, client]);
  return models;
}

type AssistantControllerOptions = Readonly<{ subjectRef?: string; shellMounted?: boolean; chatId?: string; commands?: DashboardCommandBinding; history?: AssistantHistory;
  preferenceChanged?: Binding["preferenceChanged"]; readModels?: boolean; toast?: Binding["toast"]; onNavigation?: Binding["onNavigation"] }>;

export function useAssistantController(client: AssistantQueries, authority: unknown, options: AssistantControllerOptions = {}) {
  const { subjectRef, shellMounted = true, chatId = "default", commands, history, preferenceChanged, readModels = true, toast, onNavigation } = options;
  const access = useAccountAccess();
  const { accountBinding, accountPort, readChecking } = access;
  const bindingAuthority = useMemo(() => ({ authority, account: accountBinding, shellMounted, commandScope: commands?.scope, commandExecutor: commands?.executor, commandFeedback: commands?.feedback }), [authority, accountBinding, shellMounted, commands?.scope, commands?.executor, commands?.feedback]);
  const { controller, controllers, servedClient } = useChatController(client, history, chatId);
  useControllerBinding(controller, controllers, { bindingAuthority, subjectRef, commands, preferenceChanged, toast, onNavigation, accountPort });
  useControllerLifecycle(controller, controllers, history);
  useRunWatch(history, toast);
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  useSessionPolling(client, controller, history, sessionRunIds(state));
  const servedQueue = state.turnQueue !== undefined && client.assistantChangeTurn !== undefined;
  useQueuePolling(controller, readModels, servedQueue, state.turnQueue?.activeId != null || (state.turnQueue?.items.length ?? 0) > 0);
  const account = accountPresentation(access);
  const models = useModelCatalog(servedClient, readModels, account.accountAvailable, access);
  const onAction = (action: AssistantAction) => {
    if (!readChecking() || action.type !== 'send' && action.type !== 'retry') controller.action(action);
  };
  return { state, canCompose: account.accountAvailable, models, chooseModel: (preference: AssistantModelPreference) => readChecking() ? Promise.resolve() : controller.choose(preference), authorityKey: bindingAuthority, forgetSession: (id: string) => { controllers.get(id)?.retire(); controllers.delete(id); }, onAction, stageAttachment: controller.stage, stop: controller.stop,
    queue: servedQueue ? { enqueue: controller.enqueue, editQueued: controller.editQueued, removeQueued: controller.removeQueued, stopTurn: controller.stopTurn } : undefined,
    ...account, accountRetry: () => { void accountPort.refresh?.(); } };
}
