import type { TitleReceiver } from './assistant-chat-title.js';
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
function useControllerBinding(controller: Controller, controllers: Map<string, Controller>, binding: Binding,
  { session, verified, title }: ReturnType<typeof useSessionOwner> & { title: TitleReceiver | undefined }) {
  const scope = useMemo(() => ({ controllers, session, deferred: new Set<() => void>() }), [controllers, session]);
  const owner = useRef({ controller, scope, authority: binding.authority, verified });
  useLayoutEffect(() => {
    owner.current = { controller, scope, authority: binding.authority, verified };
    for (const current of scope.controllers.values()) current.bind(verified ? binding : { ...binding, deferred: scope.deferred });
    if (verified) {
      for (const receive of scope.deferred) receive();
      scope.deferred.clear();
    }
    return controller.showTitle?.(scope.session, verified ? title : undefined);
  }, [controller, scope, binding, verified, title]);
  return {
    owns: (id: string) => owner.current.scope.controllers.get(id) === controller && owner.current.scope.session === session,
    defer: (receive: () => void) => {
      if (!verified) return owner.current.verified;
      if (owner.current.verified) return false;
      scope.deferred.add(receive);
      return true;
    },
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
  const start = useMemo(() => createChatReads({ chatId, recovering: controller.recovering, snapshot: controller.snapshot, subscribe: controller.subscribe, timer: chatTimer,
    takeFresh: () => controller.snapshot().turnQueue && history?.takeFresh(chatId),
    read: signal => readWithDeadline<unknown>(controller.readChat, 'DASHBOARD_READ_FAILED', undefined, signal),
  }), [controller, chatId, history]);
  useEffect(() => {
    if (!reads) return;
    const stop = start(open, rows), unsubscribe = history?.subscribe(controller.reconcile);
    controller.reconcile();
    return () => {
      stop();
      unsubscribe?.();
    };
  }, [start, reads, open, rows, history, controller]);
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
function readsChat(state: ReturnType<Controller["snapshot"]>, servedQueue: boolean, recovering: boolean, history?: AssistantHistory): boolean {
  return directReply(state) || history !== undefined && (servedQueue || recovering && state.turn.state === 'unknown' || state.restored === true && !state.turnQueue);
}
function hasServedQueue(client: AssistantQueries, state: ReturnType<Controller["snapshot"]>, writable: boolean): boolean {
  return writable && state.turnQueue !== undefined && client.assistantChangeTurn !== undefined;
}
type AssistantControllerOptions = Readonly<Pick<Binding, "subjectRef" | "view" | "runLabel" | "preferenceChanged" | "toast" | "onNavigation"> & {
  onAutomaticTitle?: TitleReceiver | undefined; shellMounted?: boolean; chatId?: string; commands?: DashboardCommandBinding; history?: AssistantHistory; readModels?: boolean; panelOpen?: boolean;
}>;
const opensChat = ({ readModels = true, panelOpen = true }: AssistantControllerOptions) => readModels && panelOpen;
const servedRows = (commands: DashboardCommandBinding | undefined) => commands?.authority.dayState.rows;

function receiptIdentity({ account, usingApiKey, accountBinding }: AccountAccess) {
  if (usingApiKey) return accountBinding;
  if (account.state === 'connected') return account.email;
  if (account.state === 'unavailable' && account.code === 'CHATGPT_USAGE_UNAVAILABLE') {
    const held = account.account;
    if (held?.state === 'connected') return held.email;
    if (!held || held.state === 'unavailable' && held.code === account.code) return undefined;
  }
  return account;
}

function useSessionOwner(authority: unknown, access: AccountAccess, shellMounted: boolean, commands?: DashboardCommandBinding) {
  const { accountPort, readOnlyReason } = access;
  const { actorId, client: commandClient, authority: commandAuthority, readOnlyReason: commandReadOnly } = commands?.scope ?? {};
  const scope = useMemo(() => ({
    authority, accountPort, readOnlyReason, shellMounted, actorId, commandClient, commandAuthority, commandReadOnly, executor: commands?.executor, feedback: commands?.feedback,
  }), [authority, accountPort, readOnlyReason, shellMounted, actorId, commandClient, commandAuthority, commandReadOnly, commands?.executor, commands?.feedback]);
  const identity = receiptIdentity(access);
  const [session, setSession] = useState(() => ({ scope, identity }));
  const awaitingEmail = identity === undefined && typeof session.identity === 'string';
  if (scope !== session.scope || !awaitingEmail && identity !== session.identity) {
    setSession({ scope, identity });
  }
  return { session, verified: identity !== undefined };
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
  const owner = useSessionOwner(authority, access, shellMounted, commands);
  const { session } = owner;
  const authorityKey = useMemo(() => ({ session, account: accountBinding }), [session, accountBinding]);
  const binding = useMemo<Binding>(() => ({ authority: authorityKey, session, subjectRef, view, runLabel, commands, preferenceChanged, toast, onNavigation }),
    [authorityKey, session, subjectRef, view, runLabel, commands, preferenceChanged, toast, onNavigation]);
  const currentOrigin = useMemo(() => originFor(view, subjectRef, runLabel), [view, subjectRef, runLabel]);
  const { controller, controllers, servedClient } = useChatController(client, history, chatId);
  const { owns, selected, defer } = useControllerBinding(controller, controllers, binding, { ...owner, title: writable && opensChat(options) ? options.onAutomaticTitle : undefined });
  const ownsSession = () => writable && owns(chatId) && (history === undefined || history.has(chatId));
  const account = accountPresentation(access);
  const writableScope = commands?.scope.readOnlyReason === undefined;
  const canDispatch = (textOnly = false) => ownsSession() && selected() && writableScope && !access.readChecking()
    && (accountPort.mode !== 'live' || account.accountAvailable) && currentAccount(access, textOnly);
  useControllerLifecycle(controller, controllers, writable);
  useListReads(liveHistory, toast, opensChat(options), servedRows(commands));
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const servedQueue = hasServedQueue(client, state, writable);
  useChatReads(controller, chatId, { history: liveHistory, reads: writable && client.assistantConversation !== undefined && readsChat(state, servedQueue, controller.recovering(), liveHistory),
    open: opensChat(options), rows: servedRows(commands) });
  const queue: Omit<ReturnType<typeof createTurnQueue>, 'refreshQueue' | 'followQueue'> | undefined = servedQueue ? controller : undefined;
  const models = useModelCatalog(servedClient, readModels, account.accountAvailable, access);
  return {
    state, currentOrigin, canCompose: account.accountAvailable && writableScope, models, authorityKey,
    ...controllerActions(controller, access, canDispatch, !currentAccount(access, false)),
    canDispatch,
    acceptReceipt(receive: () => void, hold?: () => void) {
      if (ownsSession() && !defer(receive)) return true;
      hold?.();
      return false;
    },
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
