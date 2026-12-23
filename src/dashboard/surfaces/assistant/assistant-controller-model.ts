import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { AssistantQueries } from '../../client/index.js';
import type { AssistantRunWatchEvent, AssistantModelCatalog } from '../../../models/dashboard/assistant.js';
import { TERMINAL_QUEUE_STATUSES } from '../../../models/dashboard/projection.js';
import { sessionRunIds } from './assistant-model.js';
import { originFor } from './assistant-origin-model.js';
import type { AssistantHistory } from './assistant-history-model.js';
import { historyFor, type AssistantControllerHistory, type Binding } from './assistant-controller-state.js';
import { buildAssistantController } from './assistant-controller-factory.js';
import type { createTurnQueue } from './assistant-turn-queue-model.js';
import { controllerActions } from './assistant-controller-commands.js';
import type { ProgressTimer } from './assistant-respond-model.js';
import { accountPresentation, useAccountAccess, type AccountAccess } from './assistant-account-model.js';

const SESSION_POLL_MS = 500;
const PROGRESS_POLL_MS = 500;
const WATCH_POLL_MS = 15_000;
const progressTimer: ProgressTimer = run => setTimeout(run, PROGRESS_POLL_MS);
export function createAssistantController(client: AssistantQueries, initialBinding: Binding, history?: AssistantControllerHistory) {
  return buildAssistantController(client, initialBinding, progressTimer, history);
}
type Controller = ReturnType<typeof createAssistantController>;
const WATCH_LINES = { finished: 'Open the chat for the run.', failed: 'Open the chat for the run.', 'needs-you': 'It waits for you. Open the chat for the run.' } as const;
const WATCH_TONES = { finished: 'success', failed: 'danger', 'needs-you': 'warning' } as const;
export function watchToast({ id, state, title }: AssistantRunWatchEvent): Parameters<NonNullable<Binding["toast"]>>[0] {
  return { tone: WATCH_TONES[state], title, description: WATCH_LINES[state], key: id, ...(state === 'needs-you' ? { sticky: true } : {}) };
}

function useChatController(client: AssistantQueries, history: AssistantHistory | undefined, chatId: string) {
  const sessions = useMemo(() => ({ client, history, controllers: new Map<string, Controller>() }), [client, history]);
  const { controllers } = sessions;
  const controller = useMemo(() => {
    let current = controllers.get(chatId);
    if (!current) {
      current = createAssistantController(sessions.client, { authority: undefined }, history?.has(chatId) ? historyFor(history, chatId) : undefined);
      controllers.set(chatId, current);
    }
    return current;
  }, [controllers, sessions, chatId, history]);
  return { controller, controllers, servedClient: sessions.client };
}

function useControllerBinding(controller: Controller, controllers: Map<string, Controller>, binding: Binding, accountPort: AccountAccess["accountPort"]): void {
  useLayoutEffect(() => {
    for (const current of controllers.values()) current.bind(binding);
  }, [controller, controllers, binding, accountPort]);
}

function useControllerLifecycle(controller: Controller, controllers: Map<string, Controller>, history: AssistantHistory | undefined, writable: boolean): void {
  useEffect(() => () => {
    if (writable && controller.snapshot().turn.state === 'waiting') controller.action({ type: 'cancel' });
    else controller.abort();
  }, [controller, writable]);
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
    return () => {
      stop();
      clearInterval(timer);
    };
  }, [history, toast]);
}

function pollSessions(controller: Controller, runIds: ReadonlySet<string>): () => void {
  const request = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let incompleteReads = 0;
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
  return () => {
    request.abort();
    clearTimeout(timer);
  };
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

function isQueueBusy({ turnQueue }: ReturnType<Controller["snapshot"]>): boolean {
  return turnQueue !== undefined && (turnQueue.activeId !== null || turnQueue.items.length > 0);
}

function useQueuePolling(controller: Controller, watched: boolean, queueBusy: boolean): void {
  useEffect(() => {
    if (!watched) return;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    const tick = () => {
      if (reading || !queueBusy && document.visibilityState === 'hidden') return;
      reading = true;
      const scheduleNext = () => {
        reading = false;
        if (!request.signal.aborted) timer = setTimeout(tick, queueBusy ? 500 : 2000);
      };
      void controller.refreshQueue(request.signal).then(scheduleNext, scheduleNext);
    };
    const visibilityChanged = () => {
      clearTimeout(timer);
      tick();
    };
    document.addEventListener('visibilitychange', visibilityChanged);
    tick();
    return () => {
      document.removeEventListener('visibilitychange', visibilityChanged);
      request.abort();
      clearTimeout(timer);
    };
  }, [controller, queueBusy, watched]);
}

function useModelCatalog(client: AssistantQueries, readModels: boolean, accountAvailable: boolean, { accountBinding, checking }: AccountAccess) {
  const [catalog, setCatalog] = useState<{ account: typeof accountBinding; models: AssistantModelCatalog['models'] }>();
  const models = !checking && catalog?.account === accountBinding ? catalog?.models : undefined;
  useEffect(() => {
    if (!readModels || !accountAvailable || client.assistantModels === undefined) return;
    const request = new AbortController();
    const publish = (next: typeof catalog) => {
      if (!request.signal.aborted) setCatalog(next);
    };
    client.assistantModels(request.signal).then(({ models }) => publish({ account: accountBinding, models }), () => publish(undefined));
    return () => request.abort();
  }, [readModels, accountAvailable, accountBinding, client]);
  return models;
}

function hasServedQueue(client: AssistantQueries, state: ReturnType<Controller["snapshot"]>, writable: boolean): boolean {
  return writable && state.turnQueue !== undefined && client.assistantChangeTurn !== undefined;
}
type AssistantControllerOptions = Readonly<Pick<Binding, "subjectRef" | "view" | "runLabel" | "preferenceChanged" | "toast" | "onNavigation"> & {
  shellMounted?: boolean; chatId?: string; commands?: DashboardCommandBinding; history?: AssistantHistory; readModels?: boolean; panelOpen?: boolean;
}>;

export function useAssistantController(client: AssistantQueries, authority: unknown, options: AssistantControllerOptions = {}) {
  const { subjectRef, view, runLabel, shellMounted = true, chatId = "default", commands, history, preferenceChanged, readModels = true, panelOpen = true, toast, onNavigation } = options;
  const access = useAccountAccess();
  const { accountBinding, accountPort, readOnlyReason } = access;
  const writable = readOnlyReason === undefined;
  const liveHistory = writable ? history : undefined;
  const { actorId, client: commandClient, authority: commandAuthority, readOnlyReason: commandReadOnly } = commands?.scope ?? {};
  const authorityKey = useMemo(() => ({
    authority, account: accountBinding, shellMounted, actorId, commandClient, commandAuthority, commandReadOnly, executor: commands?.executor, feedback: commands?.feedback,
  }), [authority, accountBinding, shellMounted, actorId, commandClient, commandAuthority, commandReadOnly, commands?.executor, commands?.feedback]);
  const binding = useMemo<Binding>(() => ({ authority: authorityKey, subjectRef, view, runLabel, commands, preferenceChanged, toast, onNavigation }),
    [authorityKey, subjectRef, view, runLabel, commands, preferenceChanged, toast, onNavigation]);
  const currentOrigin = useMemo(() => originFor(view, subjectRef, runLabel), [view, subjectRef, runLabel]);
  const { controller, controllers, servedClient } = useChatController(client, history, chatId);
  useControllerBinding(controller, controllers, binding, accountPort);
  useControllerLifecycle(controller, controllers, liveHistory, writable);
  useRunWatch(liveHistory, toast);
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  useSessionPolling(client, controller, liveHistory, sessionRunIds(state));
  const servedQueue = hasServedQueue(client, state, writable);
  const queueBusy = isQueueBusy(state);
  useQueuePolling(controller, readModels && servedQueue && (panelOpen || queueBusy), queueBusy);
  const queue: Omit<ReturnType<typeof createTurnQueue>, 'refreshQueue'> | undefined = servedQueue ? controller : undefined;
  const account = accountPresentation(access);
  const models = useModelCatalog(servedClient, readModels, account.accountAvailable, access);
  return {
    state, currentOrigin, canCompose: account.accountAvailable, models, authorityKey, ...controllerActions(controller, access),
    forgetSession: (id: string) => {
      controllers.get(id)?.retire();
      controllers.delete(id);
    },
    queue,
    toast,
    ...account,
    accountRetry: () => { if (writable) void accountPort.refresh?.(); },
  };
}
