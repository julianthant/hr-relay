import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { ASSISTANT_FAILURES, AssistantModelPreferenceViewSchema, type AssistantModelPreferenceView } from '../../../models/dashboard/assistant.js';
import type { AssistantQueries } from '../../client/index.js';
import { createHistoryStore, historyApi, reload, write, type HistoryClient } from './assistant-history-store.js';
import { convertOldHistory } from './assistant-history-convert.js';
import { historyChats } from './assistant-history-chats.js';

const OLD_KEY = 'relay-assistant-history:';

export async function createAssistantHistory(client: HistoryClient, storage: Pick<Storage, 'getItem' | 'removeItem'>, profileId: string, signal: AbortSignal) {
  const key = OLD_KEY + z.uuid().parse(profileId);
  const store = createHistoryStore(client, profileId, signal);
  const raw = storage.getItem(key);
  if (raw !== null) await convertOldHistory(store, raw, () => storage.removeItem(key));
  if (!store.blocked) {
    await reload(store);
    if (store.view.chats.length === 0) { const id = crypto.randomUUID(); await write(store, { operation: 'create', conversationId: id, title: 'New chat' }); await reload(store); }
  }
  return { ...historyApi(store), chats: historyChats(store) };
}
export type AssistantHistory = Awaited<ReturnType<typeof createAssistantHistory>>;

type HistoryResource = { authority: unknown; state: 'ready'; store: AssistantHistory; preference: AssistantModelPreferenceView['preference'] } | { authority: unknown; state: 'failed'; error: string };
const noSubscribe = () => () => {};
const noNotice = () => '';

async function loadHistory(client: AssistantQueries, signal: AbortSignal) {
  if (client.assistantModelPreference === undefined || client.assistantHistory === undefined || client.assistantConversation === undefined || client.assistantHistoryWrite === undefined) throw Error('ASSISTANT_HISTORY_UNAVAILABLE');
  const view = AssistantModelPreferenceViewSchema.parse(await client.assistantModelPreference(signal));
  const served = { assistantHistory: client.assistantHistory.bind(client), assistantConversation: client.assistantConversation.bind(client), assistantHistoryWrite: client.assistantHistoryWrite.bind(client) };
  const store = await createAssistantHistory(served, sessionStorage, view.profileId, signal);
  return { store, preference: view.preference };
}

function useHistoryResource(client: AssistantQueries, enabled: boolean, authority: unknown) {
  const [resource, setResource] = useState<HistoryResource>();
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    loadHistory(client, abort.signal).then(
      ({ store, preference }) => { if (!abort.signal.aborted) setResource({ authority, state: 'ready', store, preference }); },
      () => { if (!abort.signal.aborted) setResource({ authority, state: 'failed', error: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE }); });
    return () => abort.abort();
  }, [client, enabled, authority]);
  const preferenceChanged = useCallback((view: AssistantModelPreferenceView) => {
    setResource(prior => prior?.state === 'ready' && prior.authority === authority && prior.store.profileId === view.profileId ? { ...prior, preference: view.preference } : prior);
  }, [authority]);
  return { resource: resource?.authority === authority ? resource : undefined, preferenceChanged };
}

function useHistoryNotice(store: AssistantHistory | undefined): string {
  return useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.notice ?? noNotice);
}

export function useAssistantHistory(client: AssistantQueries, enabled: boolean, authority: unknown) {
  const { resource: current, preferenceChanged } = useHistoryResource(client, enabled, authority);
  const ready = current?.state === 'ready' ? current : undefined;
  const notice = useHistoryNotice(ready?.store);
  const shown = enabled ? ready : undefined;
  return { preferenceChanged, store: shown?.store, preference: shown?.preference, pending: enabled && current === undefined,
    blocked: ready?.store.blocked() === true, notice: current?.state === 'failed' ? current.error : notice };
}
