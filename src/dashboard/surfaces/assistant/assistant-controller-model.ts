import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AssistantQueries, RowStore } from '../../client/index.js';
import type { AssistantRunWatchEvent, AssistantModelCatalog } from '../../../models/dashboard/assistant.js';
import { readWithDeadline } from '../../client/read-deadline.js';
import { createChatReads, createListReads, directReply } from './assistant-chat-reads-model.js';
import { originFor } from './assistant-origin-model.js';
import type { AssistantHistory } from './assistant-history-model.js';
import { historyFor, type Binding } from './assistant-controller-state.js';
import { buildAssistantController } from './assistant-controller-factory.js';
import type { createTurnQueue } from './assistant-turn-queue-model.js';
import { controllerActions } from './assistant-controller-commands.js';
import { accountPresentation, useAccountAccess, type AccountAccess } from './assistant-account-model.js';

const CHAT_READ_MS = 2000;
const chatTimer = (run: () => void) => setTimeout(run, CHAT_READ_MS);
export const createAssistantController = buildAssistantController;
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

function useControllerBinding(controller: Controller, controllers: Map<string, Controller>, binding: Binding, session: object) {
  const owner = useRef({ controller, controllers, authority: binding.authority, session });
  useLayoutEffect(() => {
    owner.current = { controller, controllers, authority: binding.authority, session };
    for (const current of controllers.values()) current.bind(binding);
  }, [controller, controllers, binding, session]);
  return {
    owns: (id: string) => owner.current.controllers.get(id) === controller && owner.current.session === session,
    selected: () => owner.current.controller === controller && owner.current.authority === binding.authority,
  };
}

function useControllerLifecycle(controller: Controller, controllers: Map<string, Controller>, writable: boolean): void {
  useEffect(() => () => {
    if (writable && controller.snapshot().turn.state === 'waiting') controller.action({ type: 'cancel' });
    else controller.abort();
  }, [controller, writable]);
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
  const start = useMemo(() => createChatReads({ chatId, snapshot: controller.snapshot, subscribe: controller.subscribe, timer: chatTimer,
    takeFresh: () => controller.snapshot().turnQueue && history?.takeFresh(chatId),
    read: signal => readWithDeadline<unknown>(controller.snapshot().turnQueue ? controller.followQueue : controller.readProgress, 'DASHBOARD_READ_FAILED', undefined, signal),
  }), [controller, chatId, history]);
  useEffect(() => reads ? start(open, rows) : undefined, [start, reads, open, rows]);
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

function readsChat(state: ReturnType<Controller["snapshot"]>, servedQueue: boolean, history?: AssistantHistory): boolean {
  return directReply(state) || history !== undefined && (servedQueue || state.restored === true && !state.turnQueue);
}

function hasServedQueue(client: AssistantQueries, state: ReturnType<Controller["snapshot"]>, writable: boolean): boolean {
  return writable && state.turnQueue !== undefined && client.assistantChangeTurn !== undefined;
}
type AssistantControllerOptions = Readonly<Pick<Binding, "subjectRef" | "view" | "runLabel" | "preferenceChanged" | "toast" | "onNavigation"> & {
  shellMounted?: boolean; chatId?: string; commands?: DashboardCommandBinding; history?: AssistantHistory; readModels?: boolean; panelOpen?: boolean;
}>;

const opensChat = ({ readModels = true, panelOpen = true }: AssistantControllerOptions) => readModels && panelOpen;
const servedRows = (commands: DashboardCommandBinding | undefined) => commands?.authority.dayState.rows;

function receiptIdentity({ account, usingApiKey, apiKeyAvailable }: AccountAccess) {
  if (usingApiKey) return apiKeyAvailable;
  const held = account.state === 'unavailable' && account.code === 'CHATGPT_USAGE_UNAVAILABLE' ? account.account : account;
  return held?.state === 'connected' ? held.email : account;
}

function useSessionOwner(authority: unknown, access: AccountAccess, shellMounted: boolean, commands?: DashboardCommandBinding) {
  const { accountPort, readOnlyReason } = access;
  const { actorId, client: commandClient, authority: commandAuthority, readOnlyReason: commandReadOnly } = commands?.scope ?? {};
  const identity = receiptIdentity(access);
  return useMemo(() => ({
    authority, accountPort, identity, readOnlyReason, shellMounted, actorId, commandClient, commandAuthority, commandReadOnly, executor: commands?.executor, feedback: commands?.feedback,
  }), [authority, accountPort, identity, readOnlyReason, shellMounted, actorId, commandClient, commandAuthority, commandReadOnly, commands?.executor, commands?.feedback]);
}

function currentAccount({ accountPort, accountBinding }: AccountAccess, textOnly: boolean) {
  const access = accountPort.getAssistantAccess?.();
  if (access?.mode === 'api-key') return access === accountBinding && access.apiKeyAvailable;
  const account = accountPort.getSnapshot();
  if (account !== accountBinding) return false;
  if (account.state === 'connected') return account.planUsage === 'enabled';
  return accountPort.mode === 'preview' || textOnly && account.state === 'unavailable' && account.code === 'CHATGPT_USAGE_UNAVAILABLE';
}

export function useAssistantController(client: AssistantQueries, authority: unknown, options: AssistantControllerOptions = {}) {
  const { subjectRef, view, runLabel, shellMounted = true, chatId = "default", commands, history, preferenceChanged, readModels = true, toast, onNavigation } = options;
  const access = useAccountAccess();
  const { accountBinding, accountPort, readOnlyReason } = access;
  const writable = readOnlyReason === undefined;
  const liveHistory = writable ? history : undefined;
  const session = useSessionOwner(authority, access, shellMounted, commands);
  const authorityKey = useMemo(() => ({ session, account: accountBinding }), [session, accountBinding]);
  const binding = useMemo<Binding>(() => ({ authority: authorityKey, session, subjectRef, view, runLabel, commands, preferenceChanged, toast, onNavigation }),
    [authorityKey, session, subjectRef, view, runLabel, commands, preferenceChanged, toast, onNavigation]);
  const currentOrigin = useMemo(() => originFor(view, subjectRef, runLabel), [view, subjectRef, runLabel]);
  const { controller, controllers, servedClient } = useChatController(client, history, chatId);
  const { owns, selected } = useControllerBinding(controller, controllers, binding, session);
  const ownsSession = () => writable && owns(chatId) && (history === undefined || history.has(chatId));
  const account = accountPresentation(access);
  const canDispatch = (textOnly = false) => ownsSession() && selected() && commands?.scope.readOnlyReason === undefined && !access.readChecking()
    && (accountPort.mode !== 'live' || account.accountAvailable) && currentAccount(access, textOnly);
  useControllerLifecycle(controller, controllers, writable);
  useListReads(liveHistory, toast, opensChat(options), servedRows(commands));
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const servedQueue = hasServedQueue(client, state, writable);
  useChatReads(controller, chatId, { history: liveHistory, reads: writable && client.assistantConversation !== undefined && readsChat(state, servedQueue, liveHistory),
    open: opensChat(options), rows: servedRows(commands) });
  const queue: Omit<ReturnType<typeof createTurnQueue>, 'refreshQueue' | 'followQueue'> | undefined = servedQueue ? controller : undefined;
  const models = useModelCatalog(servedClient, readModels, account.accountAvailable, access);
  return {
    state, currentOrigin, canCompose: account.accountAvailable, models, authorityKey, ...controllerActions(controller, access, canDispatch),
    ownsSession, canDispatch,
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
