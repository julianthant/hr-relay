import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { AssistantQueries, RowStore } from '../../client/index.js';
import type { AssistantRunWatchEvent, AssistantModelCatalog } from '../../../models/dashboard/assistant.js';
import { readWithDeadline } from '../../client/read-deadline.js';
import { createChatReads, createListReads } from './assistant-chat-reads-model.js';
import { originFor } from './assistant-origin-model.js';
import type { AssistantHistory } from './assistant-history-model.js';
import { historyFor, type AssistantControllerHistory, type Binding } from './assistant-controller-state.js';
import { buildAssistantController } from './assistant-controller-factory.js';
import type { createTurnQueue } from './assistant-turn-queue-model.js';
import { controllerActions } from './assistant-controller-commands.js';
import type { ProgressTimer } from './assistant-progress-reads.js';
import { accountPresentation, useAccountAccess, type AccountAccess } from './assistant-account-model.js';

const CHAT_READ_MS = 2000;
const PROGRESS_POLL_MS = 500;
const chatTimer: ProgressTimer = run => setTimeout(run, CHAT_READ_MS);
const progressTimer: ProgressTimer = run => setTimeout(run, PROGRESS_POLL_MS);
export function createAssistantController(client: AssistantQueries, initialBinding: Binding, history?: AssistantControllerHistory) {
  return buildAssistantController(client, initialBinding, progressTimer, history);
}
type Controller = ReturnType<typeof createAssistantController>;
const WATCH_TONES = { finished: 'success', failed: 'danger', 'needs-you': 'warning' } as const;
export function watchToast({ id, state, title }: AssistantRunWatchEvent): Parameters<NonNullable<Binding["toast"]>>[0] {
  return { tone: WATCH_TONES[state], title, key: id, ...(state === 'needs-you' ? { sticky: true } : {}) };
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

function useControllerBinding(controller: Controller, controllers: Map<string, Controller>, binding: Binding,
  { accountPort, panelOpen }: Pick<AccountAccess, 'accountPort'> & { panelOpen: boolean }): void {
  useLayoutEffect(() => {
    for (const current of controllers.values()) {
      current.bind(binding);
      current.showProgress(current === controller && panelOpen);
    }
  }, [controller, controllers, binding, accountPort, panelOpen]);
}

function useControllerLifecycle(controller: Controller, controllers: Map<string, Controller>,
  { history, writable, panelOpen }: { history: AssistantHistory | undefined; writable: boolean; panelOpen: boolean }): void {
  useEffect(() => () => {
    if (writable && controller.snapshot().turn.state === 'waiting') controller.action({ type: 'cancel' });
    else controller.abort();
  }, [controller, writable]);
  useEffect(() => {
    if (!panelOpen || history === undefined || !controller.snapshot().restored || controller.snapshot().turnQueue !== undefined) return;
    const request = new AbortController();
    controller.restoreProgress(request.signal);
    return () => request.abort();
  }, [controller, history, panelOpen]);
  useEffect(() => () => { for (const current of controllers.values()) current.abort(); }, [controllers]);
}

function useListReads(history: AssistantHistory | undefined, toast: Binding["toast"], open: boolean, rows: RowStore | undefined): void {
  const start = useMemo(() => history && createListReads({ read: history.poll, timer: chatTimer, takeFresh: () => history.takeFresh() }), [history]);
  useEffect(() => {
    const stopWatch = toast && history?.onWatch(events => { for (const event of events) toast(watchToast(event)); });
    const stopReads = start?.(open, rows);
    return () => {
      stopWatch?.();
      stopReads?.();
    };
  }, [history, toast, start, open, rows]);
}

function useChatReads(controller: Controller, chatId: string, served: Readonly<{ history: AssistantHistory | undefined; reads: boolean; open: boolean; rows: RowStore | undefined }>): void {
  const { history, reads, open, rows } = served;
  const start = useMemo(() => createChatReads({
    chatId, snapshot: controller.snapshot, subscribe: controller.subscribe, responsePending: controller.responsePending,
    timer: chatTimer, takeFresh: () => history?.takeFresh(chatId),
    read: signal => readWithDeadline(current => controller.followQueue(current), 'DASHBOARD_READ_FAILED', undefined, signal),
  }), [controller, chatId, history]);
  useEffect(() => reads ? start(open, rows) : undefined, [start, reads, open, rows]);
}

function useModelCatalog(client: AssistantQueries, open: boolean, available: boolean, { accountBinding, checking }: AccountAccess) {
  const selection = useMemo(() => ({ client, accountBinding, available, loaded: false }), [client, accountBinding, available]);
  const [catalog, setCatalog] = useState<{ selection: typeof selection; models: AssistantModelCatalog['models'] }>();
  useEffect(() => {
    if (!open || !selection.available || selection.loaded) return;
    let request: AbortController | undefined;
    const followVisibility = () => {
      if (document.visibilityState === 'hidden') {
        request?.abort();
        request = undefined;
        return;
      }
      if (request !== undefined || selection.loaded) return;
      const read = selection.client.assistantModels?.bind(selection.client);
      if (read === undefined) return;
      const current = new AbortController();
      request = current;
      void read(current.signal).then(({ models }) => {
        if (current.signal.aborted) return;
        selection.loaded = true;
        setCatalog({ selection, models });
      }, () => undefined);
    };
    document.addEventListener('visibilitychange', followVisibility);
    followVisibility();
    return () => {
      document.removeEventListener('visibilitychange', followVisibility);
      request?.abort();
    };
  }, [open, selection]);
  return !checking && catalog?.selection === selection ? catalog.models : undefined;
}

function hasServedQueue(client: AssistantQueries, state: ReturnType<Controller["snapshot"]>, writable: boolean): boolean {
  return writable && state.turnQueue !== undefined && client.assistantChangeTurn !== undefined;
}
type AssistantControllerOptions = Readonly<Pick<Binding, "subjectRef" | "view" | "runLabel" | "preferenceChanged" | "toast" | "onNavigation"> & {
  shellMounted?: boolean; chatId?: string; commands?: DashboardCommandBinding; history?: AssistantHistory; readModels?: boolean;
  panelOpen?: boolean; conversationOpen?: boolean; accountOpen?: boolean;
}>;

const opensChat = ({ readModels = true, panelOpen = true }: AssistantControllerOptions) => readModels && panelOpen;
const servedRows = (commands: DashboardCommandBinding | undefined) => commands?.authority.dayState.rows;

function commandScope(commands: DashboardCommandBinding | undefined) {
  const { actorId, client: commandClient, authority: commandAuthority, readOnlyReason: commandReadOnly } = commands?.scope ?? {};
  return { actorId, commandClient, commandAuthority, commandReadOnly, executor: commands?.executor, feedback: commands?.feedback };
}

export function useAssistantController(client: AssistantQueries, authority: unknown, options: AssistantControllerOptions = {}) {
  const { subjectRef, view, runLabel, shellMounted = true, chatId = "default", commands, history, preferenceChanged, toast, onNavigation } = options;
  const access = useAccountAccess(options.accountOpen ?? opensChat(options));
  const { accountBinding, accountPort, readOnlyReason } = access;
  const writable = readOnlyReason === undefined;
  const liveHistory = writable ? history : undefined;
  const { actorId, commandClient, commandAuthority, commandReadOnly, executor, feedback } = commandScope(commands);
  const authorityKey = useMemo(() => ({
    authority, account: accountBinding, shellMounted, actorId, commandClient, commandAuthority, commandReadOnly, executor, feedback,
  }), [authority, accountBinding, shellMounted, actorId, commandClient, commandAuthority, commandReadOnly, executor, feedback]);
  const binding = useMemo<Binding>(() => ({ authority: authorityKey, subjectRef, view, runLabel, commands, preferenceChanged, toast, onNavigation }),
    [authorityKey, subjectRef, view, runLabel, commands, preferenceChanged, toast, onNavigation]);
  const currentOrigin = useMemo(() => originFor(view, subjectRef, runLabel), [view, subjectRef, runLabel]);
  const { controller, controllers, servedClient } = useChatController(client, history, chatId);
  const conversationOpen = options.conversationOpen ?? options.panelOpen ?? true;
  useControllerBinding(controller, controllers, binding, { accountPort, panelOpen: conversationOpen });
  useControllerLifecycle(controller, controllers, { history: liveHistory, writable, panelOpen: conversationOpen });
  const open = opensChat(options);
  useListReads(liveHistory, toast, open, servedRows(commands));
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const servedQueue = hasServedQueue(client, state, writable);
  useChatReads(controller, chatId, { history: liveHistory, reads: servedQueue && liveHistory !== undefined && client.assistantConversation !== undefined,
    open: open && conversationOpen, rows: servedRows(commands) });
  const queue: Omit<ReturnType<typeof createTurnQueue>, 'refreshQueue' | 'followQueue'> | undefined = servedQueue ? controller : undefined;
  const account = accountPresentation(access);
  const models = useModelCatalog(servedClient, open && conversationOpen, account.accountAvailable, access);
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
