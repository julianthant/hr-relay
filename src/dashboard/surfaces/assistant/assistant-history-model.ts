import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { z } from 'zod';
import { ASSISTANT_FAILURES, AssistantModelPreferenceViewSchema, type AssistantModelPreferenceView } from '../../../models/dashboard/assistant.js';
import type { AssistantChanges } from '../../../models/dashboard/subscription.js';
import type { AssistantQueries, RowStore } from '../../client/index.js';
import { AssistantAttentionContext } from '../shell/assistant-launcher-model.js';
import { historyApi, LIST_READ } from './assistant-history-api.js';
import { createHistoryStore, reload, type HistoryClient, type HistoryStore } from './assistant-history-store.js';
import { convertOldHistory } from './assistant-history-convert.js';
import { createChat, historyChats } from './assistant-history-chats.js';

const OLD_KEY = 'relay-assistant-history:';

type OldStorage = Pick<Storage, 'getItem' | 'removeItem'>;

async function openHistory(store: HistoryStore, storage: OldStorage, served?: () => AssistantChanges | undefined) {
  const { profileId, signal } = store, key = OLD_KEY + z.uuid().parse(profileId);
  const raw = storage.getItem(key);
  if (raw !== null) await convertOldHistory(store, raw, () => {
    signal.throwIfAborted();
    storage.removeItem(key);
  });
  if (!store.blocked) {
    const changes = served?.();
    await reload(store);
    const open = store.view.selectedId ?? store.view.chats[0]?.id;
    if (open === undefined) await createChat(store, served);
    else store.fresh.set(open, { changes });
    store.fresh.set(LIST_READ, { changes });
  }
  return { ...historyApi(store), chats: historyChats(store, served) };
}
export const createAssistantHistory = (client: HistoryClient, storage: OldStorage, profileId: string, signal: AbortSignal) =>
  openHistory(createHistoryStore(client, profileId, signal), storage);
export type AssistantHistory = Awaited<ReturnType<typeof createAssistantHistory>>;

type HistoryResource =
  | { scope: object; state: 'ready'; attempt: number; store: AssistantHistory; preference: AssistantModelPreferenceView['preference'] }
  | { scope: object; state: 'failed'; error: string };
const noSubscribe = () => () => {};
const noNotice = () => '';

type LoadContext = Readonly<{ reason: string | undefined; changes: () => AssistantChanges | undefined }>;

async function loadHistory(client: AssistantQueries, signal: AbortSignal, { reason, changes }: LoadContext) {
  if (client.assistantModelPreference === undefined || client.assistantHistory === undefined || client.assistantConversation === undefined || client.assistantHistoryWrite === undefined) throw Error('ASSISTANT_HISTORY_UNAVAILABLE');
  const view = AssistantModelPreferenceViewSchema.parse(await client.assistantModelPreference(signal));
  signal.throwIfAborted();
  const served = {
    assistantHistory: client.assistantHistory.bind(client),
    assistantConversation: client.assistantConversation.bind(client),
    assistantHistoryWrite: client.assistantHistoryWrite.bind(client),
  };
  const store = reason === undefined ? await openHistory(createHistoryStore(served, view.profileId, signal), sessionStorage, changes) : await readOnlyHistory(served, view.profileId, signal, reason);
  return { store, preference: view.preference };
}

async function readOnlyHistory(client: HistoryClient, profileId: string, signal: AbortSignal, reason: string): Promise<AssistantHistory> {
  const store = createHistoryStore(client, profileId, signal, reason);
  await reload(store);
  return { ...historyApi(store), chats: historyChats(store) };
}

type ResourceContext = Readonly<{ readOnlyReason: string | undefined; rows: RowStore | undefined }>;

function useHistoryResource(client: AssistantQueries, enabled: boolean, authority: unknown, { readOnlyReason, rows }: ResourceContext) {
  const setAttention = useContext(AssistantAttentionContext)?.[1];
  const [resource, setResource] = useState<HistoryResource>();
  const [attempt, setAttempt] = useState(0);
  const scope = useMemo(() => ({ client, enabled, authority, readOnlyReason }), [client, enabled, authority, readOnlyReason]);
  const served = useRef(rows);
  served.current = rows;
  useLayoutEffect(() => {
    if (!scope.enabled) return;
    const abort = new AbortController();
    queueMicrotask(() => {
      if (abort.signal.aborted) return;
      void loadHistory(scope.client, abort.signal, { reason: scope.readOnlyReason, changes: () => served.current?.assistantChanges() }).then(
        ({ store, preference }) => {
          if (abort.signal.aborted) return;
          setAttention?.({ subscribe: store.subscribe, needsYou: store.needsYou });
          setResource({ scope, state: 'ready', attempt, store, preference });
        },
        () => { if (!abort.signal.aborted) setResource({ scope, state: 'failed', error: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE }); });
    });
    return () => {
      abort.abort();
      setAttention?.(undefined);
    };
  }, [scope, attempt, setAttention]);
  const readAgain = useCallback(() => setAttempt(count => count + 1), []);
  const preferenceChanged = useCallback((view: AssistantModelPreferenceView) => {
    setResource(prior => prior?.state === 'ready' && prior.scope === scope && prior.store.profileId === view.profileId ? { ...prior, preference: view.preference } : prior);
  }, [scope]);
  return { resource: resource?.scope === scope ? resource : undefined, preferenceChanged, readAgain };
}

function useHistoryNotice(store: AssistantHistory | undefined): string {
  return useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.notice ?? noNotice);
}

export function useAssistantHistory(client: AssistantQueries, enabled: boolean, authority: unknown, rows?: RowStore) {
  const readOnlyReason = useDashboardReadOnlyReason();
  const { resource: current, preferenceChanged, readAgain } = useHistoryResource(client, enabled, authority, { readOnlyReason, rows });
  const ready = current?.state === 'ready' ? current : undefined;
  const notice = useHistoryNotice(ready?.store);
  const shown = enabled ? ready : undefined;
  const blocked = ready?.store.blocked() === true;
  const shownNotice = current?.state === 'failed' ? current.error : notice;
  const retry = () => { if (ready === undefined || blocked) readAgain(); else void Promise.allSettled([ready.store.poll()]); };
  return { readOnlyReason, preferenceChanged, store: shown?.store, preference: shown?.preference, pending: enabled && current === undefined,
    blocked, notice: shownNotice, failed: shownNotice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE, retry,
    session: ready === undefined ? undefined : `${ready.store.profileId}:${String(ready.attempt)}` };
}
