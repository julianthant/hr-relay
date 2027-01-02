import { ASSISTANT_FAILURES, type AssistantHistoryView } from '../../../models/dashboard/assistant.js';
import type { AssistantChanges } from '../../../models/dashboard/subscription.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { HubChat, HubChatsPort } from '../shell/hub-shell-model.js';
import { restoreSelection } from './assistant-history-drafts.js';
import { editCapture, verifyEditReadback } from './assistant-history-edit.js';
import { matchesSummary, rememberDetail } from './assistant-history-edit-evidence.js';
import {
  changed, inTurn, observe, readBack, readServedChat, reload, reportServed, requireRevision, write, type HistoryStore,
} from './assistant-history-store.js';

const DAY_MS = 86_400_000;

function chatOf({ id, title, revision, editToken, createdAt }: AssistantHistoryView['chats'][number], now: number): HubChat {
  const created = new Date(createdAt);
  const days = Math.floor((new Date(now).setHours(0, 0, 0, 0) - new Date(created).setHours(0, 0, 0, 0)) / DAY_MS);
  const minutes = Math.max(0, Math.floor((now - created.getTime()) / 60_000));
  return { id, title, edit: { expectedRevision: revision, expectedEditToken: editToken },
    minutes, group: days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : 'Earlier' };
}

type ServedChanges = () => AssistantChanges | undefined;

export async function createChat(store: HistoryStore, served?: ServedChanges, signal = store.signal): Promise<string> {
  const id = crypto.randomUUID();
  await inTurn(store, async () => {
    signal.throwIfAborted();
    await write(store, { operation: 'create', conversationId: id, title: 'New chat' }, signal);
  }, 'selections');
  const changes = served?.();
  await reload(store, false, signal);
  store.fresh.set(id, { changes });
  return id;
}

const listedRevision = ({ chats }: Pick<AssistantHistoryView, 'chats'>, id: string) => chats.find(chat => chat.id === id)?.revision;

function targetOf(store: HistoryStore, id: string, known: number) {
  const listed = listedRevision(store.view, id) ?? 0;
  return { conversationId: id, expectedRevision: Math.max(requireRevision(store, id), listed, known) };
}

async function saveSelection(store: HistoryStore, unverified: Set<string>, id: string, signal: AbortSignal): Promise<number> {
  const known = unverified.has(id) ? (await readServedChat(store, id, signal)).revision : 0;
  signal.throwIfAborted();
  unverified.add(id);
  const target = targetOf(store, id, known);
  const saved = await write(store, { operation: 'select', ...target }, signal);
  if (saved.state !== 'saved' || saved.conversationId !== id || saved.revision !== target.expectedRevision + 1) {
    throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  }
  return saved.revision;
}

function selectionRow(store: HistoryStore, id: string, saved: number, { conversation, list, reported }: Awaited<ReturnType<typeof readBack>>) {
  const latest = store.reported !== reported ? store.reported : list;
  const needed = Math.max(saved, listedRevision(store.view, id) ?? Infinity);
  const stillSelected = list.selectedId === id && latest.selectedId === id;
  const row = latest.chats.find(chat => chat.id === id);
  if (conversation.id !== id || conversation.revision < needed || store.readOnlyReason === undefined && !stillSelected
    || !matchesSummary(row, conversation) || latest !== list && !matchesSummary(list.chats.find(chat => chat.id === id), conversation)) {
    throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  }
  return { row, newerReport: latest !== list };
}

type Selection = {
  id: string; signal: AbortSignal; replaceDraft: HubChat['replaceDraft']; shownId: string | undefined;
};

function checkReplacement(store: HistoryStore, { id, signal, replaceDraft }: Selection, started: number) {
  signal.throwIfAborted();
  const draft = store.drafts.get(id);
  if (draft?.state !== 'failed' || draft.replaceDraft !== replaceDraft || draft.latest !== replaceDraft
    || started < (store.detailVersions.get(id) ?? 0)) {
    throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  }
}

async function selectChat(store: HistoryStore, unverified: Set<string>, choice: Selection): Promise<void> {
  const { id, signal, replaceDraft, shownId } = choice;
  const returning = shownId !== id && store.conversations.has(id);
  const draft = store.drafts.get(id);
  const writable = store.readOnlyReason === undefined;
  if (!writable && listedRevision(store.view, id) === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
  const saved = writable ? await inTurn(store, () => saveSelection(store, unverified, id, signal), 'selections') : 0;
  const snapshot = await readBack(store, id, signal);
  signal.throwIfAborted();
  const { conversation, list, started } = snapshot;
  let selection = selectionRow(store, id, saved, snapshot);
  if (replaceDraft !== undefined) {
    const verified = selection.row;
    await verifyEditReadback(store, verified, conversation);
    checkReplacement(store, choice, started);
    selection = selectionRow(store, id, saved, snapshot);
    if (selection.row.editToken !== verified.editToken) {
      throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
    }
  }
  const { row, newerReport } = selection;
  if (!observe(store, conversation, started)) throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  if (replaceDraft !== undefined || returning && draft === store.drafts.get(id) && (draft === undefined || draft.state === 'saved')) {
    restoreSelection(store, draft, conversation);
  }
  const chats = store.view.chats.map(chat => chat.id === id ? row : chat);
  store.view = { ...store.view, chats, selectedId: id };
  unverified.delete(id);
  if (store.conversations.get(id) === conversation) rememberDetail(store, row, conversation, { started, selected: true });
  if (!newerReport) reportServed(store, list);
  changed(store);
}

export function historyChats(store: HistoryStore, served?: ServedChanges): HubChatsPort {
  const consent = editCapture(store);
  const unverified = new Set<string>();
  const whileChosen = (chosen = store.signal) => AbortSignal.any([store.signal, chosen]);
  const selectedId = () => store.view.selectedId ?? store.view.chats[0]?.id;
  return {
    source: 'local', prepareEdit: (chat, automatic) => consent.prepareEdit(chat, automatic),
    read: () => {
      const now = systemClock.nowMs();
      return store.view.chats.filter(({ id, expiresAt }) => id === selectedId() || Date.parse(expiresAt) > now).map(chat => {
        const replaceDraft = store.drafts.get(chat.id)?.replaceDraft;
        return { ...chatOf(chat, now), ...(replaceDraft && { replaceDraft }) };
      });
    },
    subscribe(listener) {
      store.listeners.add(listener);
      return () => { store.listeners.delete(listener); };
    },
    version: () => store.view,
    selectedId,
    select: (id, chosen, replaceDraft, shownId) => selectChat(store, unverified, { id, signal: whileChosen(chosen), replaceDraft, shownId }),
    async create(chosen) {
      const id = await createChat(store, served, whileChosen(chosen));
      const created = store.view.chats.find(chat => chat.id === id);
      if (created === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
      return chatOf(created, systemClock.nowMs());
    },
    async rename(id, name, captured) {
      const title = name.trim();
      if (!title || title.length > 200) throw Error('HUB_CHAT_TITLE_INVALID');
      await consent.write(id, captured ?? null, { operation: 'rename', title });
    },
    async remove(id, captured) {
      await consent.write(id, captured ?? null, { operation: 'clear' });
      await reload(store);
    },
  };
}
