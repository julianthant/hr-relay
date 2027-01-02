// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SETTINGS_READ_DEADLINE_MS } from '../../../../src/dashboard/client/read-deadline.js';
import { historyChats } from '../../../../src/dashboard/surfaces/assistant/assistant-history-chats.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { createHistoryStore, reload } from '../../../../src/dashboard/surfaces/assistant/assistant-history-store.js';
import { assistantNeeds } from '../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js';
import { ASSISTANT_CHAT_TTL_MS, ASSISTANT_FAILURES } from '../../../../src/models/dashboard/assistant.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';

let server: ReturnType<typeof assistantHistoryServer>;
const openWindow = (client = server.client, signal = new AbortController().signal) =>
  createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, signal);
const titles = (history: Awaited<ReturnType<typeof openWindow>>) => history.chats.read().map(({ title }) => title).sort();

beforeEach(() => { server = assistantHistoryServer(); });
afterEach(() => {
  vi.useRealTimers();
  server.close();
});

it('shows chats created, renamed and deleted in a second window and keeps its own open chat', async () => {
  const first = await openWindow();
  const own = first.chats.selectedId?.();
  assert.ok(own);
  const second = await openWindow();
  const created = await second.chats.create();
  await second.chats.rename(created.id, 'From the second window');
  const heard = vi.fn();
  first.chats.subscribe?.(heard);
  await first.poll();
  expect(heard).toHaveBeenCalled();
  expect(titles(first)).toEqual(['From the second window', 'New chat']);
  expect(first.chats.selectedId?.()).toBe(own);
  await second.chats.remove(created.id, second.chats.read().find(chat => chat.id === created.id)?.edit);
  await first.poll();
  expect(titles(first)).toEqual(['New chat']);
});

it('opens a loaded chat when the open one was deleted in a second window', async () => {
  const first = await openWindow();
  const own = first.chats.selectedId?.();
  assert.ok(own);
  const second = await openWindow();
  const created = await second.chats.create();
  await second.chats.remove(own, second.chats.read().find(chat => chat.id === own)?.edit);
  await first.poll();
  expect(first.chats.selectedId?.()).toBe(created.id);
  expect(first.has(created.id)).toBe(true);
  expect(first.has(own)).toBe(false);
});

it.each([undefined, null])('refreshes history without submitting a confirmation with %s evidence', async missing => {
  const assistantHistory = vi.fn(server.client.assistantHistory.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistory });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const start = server.writes.length;
  assistantHistory.mockClear();
  await expect(history.chats.remove(own, missing)).rejects.toThrow(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
  expect(assistantHistory).toHaveBeenCalledTimes(1);
  expect(server.writes.slice(start)).toEqual([]);
  expect(history.has(own)).toBe(true);
});

it('drops an expired chat from the list without a read', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = new Date('2026-10-01T12:00:00.000Z');
  vi.setSystemTime(start);
  const history = await openWindow();
  vi.setSystemTime(start.getTime() + 60_000);
  await history.chats.create();
  expect(history.chats.read()).toHaveLength(2);
  vi.setSystemTime(start.getTime() + ASSISTANT_CHAT_TTL_MS + 1000);
  expect(history.chats.read()).toHaveLength(1);
});

it('takes the unavailable notice away once the list can be read again', async () => {
  const assistantHistory = vi.fn(server.client.assistantHistory.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistory });
  assistantHistory.mockRejectedValueOnce(new Error('offline'));
  await expect(history.poll()).rejects.toThrow('offline');
  expect(history.notice()).toBe(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  expect(await history.poll()).toBe(true);
  expect(history.notice()).toBe('');
});

it('applies list reads in the order they were asked for', async () => {
  const assistantHistory = vi.fn(server.client.assistantHistory.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistory });
  const old = await server.client.assistantHistory();
  const held = Promise.withResolvers<typeof old>();
  assistantHistory.mockReturnValueOnce(held.promise);
  const reading = history.poll();
  const creating = history.chats.create();
  held.resolve(old);
  await reading;
  await creating;
  expect(history.chats.read()).toHaveLength(2);
});

it('selects, renames and deletes a loaded chat that changed while another one was open', async () => {
  const first = await openWindow();
  const own = first.chats.selectedId?.();
  assert.ok(own);
  await first.chats.create();
  const second = await openWindow();
  const changeElsewhere = async (title: string) => {
    await second.poll();
    await second.chats.rename(own, title);
    await first.poll();
  };
  await changeElsewhere('Changed once');
  await first.chats.select?.(own);
  expect(first.chats.selectedId?.()).toBe(own);
  await first.chats.create();
  await changeElsewhere('Changed twice');
  await first.chats.rename(own, 'Renamed here');
  expect(titles(first)).toContain('Renamed here');
  await changeElsewhere('Changed again');
  await first.chats.remove(own, first.chats.read().find(chat => chat.id === own)?.edit);
  expect(first.has(own)).toBe(false);
});

it('opens a selected chat only after a readback at its saved revision, and again after a failed readback', async () => {
  const assistantConversation = vi.fn(server.client.assistantConversation.bind(server.client));
  const history = await openWindow({ ...server.client, assistantConversation });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const created = await history.chats.create();
  const old = await server.client.assistantConversation(own);
  assistantConversation.mockImplementationOnce(async id => {
    history.observe(await server.client.assistantConversation(id));
    return old;
  });
  await expect(history.chats.select?.(own)).rejects.toThrow(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  expect(history.revision(own)).toBeGreaterThan(old.revision);
  expect(history.chats.selectedId?.()).toBe(created.id);
  const saves = server.writes.length;
  assistantConversation.mockImplementationOnce(id => server.client.assistantConversation(id)).mockRejectedValueOnce(new Error('offline'));
  await expect(history.chats.select?.(own)).rejects.toThrow('offline');
  expect(server.writes).toHaveLength(saves + 1);
  expect(history.chats.selectedId?.()).toBe(created.id);
  await history.chats.select?.(own);
  expect(history.chats.selectedId?.()).toBe(own);
});

it.each([['writable', undefined], ['read-only', 'Read only']])('refuses a transcript older than its served list entry in a %s window, and opens the current one next', async (_, reason) => {
  const seeded = await openWindow(), own = seeded.chats.selectedId?.();
  assert.ok(own);
  const created = await seeded.chats.create(), saved = server.writes.length;
  const assistantConversation = vi.fn(server.client.assistantConversation.bind(server.client));
  const store = createHistoryStore({ ...server.client, assistantConversation }, server.profileId, new AbortController().signal, reason);
  await reload(store);
  const chats = historyChats(store);
  assistantConversation.mockImplementationOnce(id => {
    const read = server.client.assistantConversation(id);
    const { revision, editToken } = server.repository.list(server.now()).chats.find(row => row.id === id) ?? assert.fail();
    server.repository.apply({ operation: 'rename', conversationId: id, expectedRevision: revision, expectedEditToken: editToken, title: 'Renamed elsewhere' }, server.now());
    return read;
  });
  await expect(chats.select?.(own)).rejects.toThrow(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  expect(chats.selectedId?.()).toBe(created.id);
  await chats.select?.(own);
  expect(chats.selectedId?.()).toBe(own);
  expect(store.conversations.get(own)?.title).toBe('Renamed elsewhere');
  expect(server.writes).toHaveLength(saved + (reason === undefined ? 2 : 0));
});

it('refuses a selected chat that was deleted before its readback list', async () => {
  const assistantConversation = vi.fn(server.client.assistantConversation.bind(server.client));
  const history = await openWindow({ ...server.client, assistantConversation });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const created = await history.chats.create();
  assistantConversation.mockImplementationOnce(id => {
    const read = server.client.assistantConversation(id);
    const { revision, editToken } = server.repository.list(server.now()).chats.find(row => row.id === id) ?? assert.fail();
    server.repository.apply({ operation: 'clear', conversationId: id, expectedRevision: revision, expectedEditToken: editToken }, server.now());
    return read;
  });
  await expect(history.chats.select?.(own)).rejects.toThrow(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  expect(history.chats.selectedId?.()).toBe(created.id);
});

it('refuses a selection that another window replaced before the readback list, and opens the chat when it is chosen again', async () => {
  const assistantHistory = vi.fn(server.client.assistantHistory.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistory });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const created = await history.chats.create();
  assistantHistory.mockImplementationOnce(() => {
    const { revision } = server.repository.conversation(created.id, server.now()) ?? assert.fail();
    server.repository.apply({ operation: 'select', conversationId: created.id, expectedRevision: revision }, server.now());
    return server.client.assistantHistory();
  });
  await expect(history.chats.select?.(own)).rejects.toThrow(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  expect(history.chats.selectedId?.()).toBe(created.id);
  await history.chats.select?.(own);
  expect(history.chats.selectedId?.()).toBe(own);
  expect((await openWindow()).chats.selectedId?.()).toBe(own);
});

it.each(['another chat', 'the same chat', 'New chat'])('saves %s only after an earlier selection request settles, and keeps the newer choice', async newer => {
  const assistantHistoryWrite = vi.fn(server.client.assistantHistoryWrite.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistoryWrite });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const other = await history.chats.create(), open = await history.chats.create();
  const choose = async () => {
    if (newer === 'New chat') return (await history.chats.create()).id;
    const id = newer === 'the same chat' ? own : other.id;
    await history.chats.select?.(id);
    return id;
  };
  const arrival = Promise.withResolvers<void>(), choice = new AbortController(), saved = server.writes.length;
  assistantHistoryWrite.mockClear();
  assistantHistoryWrite.mockImplementationOnce(async input => {
    await arrival.promise;
    return server.client.assistantHistoryWrite(input);
  });
  const late = Promise.allSettled([history.chats.select?.(own, choice.signal)]);
  await vi.waitFor(() => expect(assistantHistoryWrite).toHaveBeenCalledTimes(1));
  choice.abort();
  const choosing = choose();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(assistantHistoryWrite).toHaveBeenCalledTimes(1);
  expect((await server.client.assistantHistory()).selectedId).toBe(open.id);
  arrival.resolve();
  const chosen = await choosing;
  expect(await late).toMatchObject([{ status: 'rejected' }]);
  expect(server.writes.slice(saved)).toMatchObject([
    { operation: 'select', conversationId: own },
    { operation: newer === 'New chat' ? 'create' : 'select', conversationId: chosen },
  ]);
  expect(history.chats.selectedId?.()).toBe(chosen);
  expect((await openWindow()).chats.selectedId?.()).toBe(chosen);
});

it('never sends a selection that was replaced while it waited for an earlier one', async () => {
  const assistantHistoryWrite = vi.fn(server.client.assistantHistoryWrite.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistoryWrite });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const other = await history.chats.create();
  const arrival = Promise.withResolvers<void>(), choice = new AbortController(), saved = server.writes.length;
  assistantHistoryWrite.mockImplementationOnce(async input => {
    await arrival.promise;
    return server.client.assistantHistoryWrite(input);
  });
  assistantHistoryWrite.mockClear();
  const sent = history.chats.select?.(own);
  await vi.waitFor(() => expect(assistantHistoryWrite).toHaveBeenCalledTimes(1));
  const replaced = Promise.allSettled([history.chats.select?.(other.id, choice.signal), history.chats.create(choice.signal)]);
  await new Promise(resolve => setTimeout(resolve, 0));
  choice.abort();
  arrival.resolve();
  await sent;
  expect((await replaced).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  expect(server.writes.slice(saved)).toMatchObject([{ operation: 'select', conversationId: own }]);
  expect(history.chats.selectedId?.()).toBe(own);
});

it.each(['New chat', 'a refused selection'])('opens a newer choice while the list read after %s is held', async earlier => {
  const assistantHistory = vi.fn(server.client.assistantHistory.bind(server.client));
  const assistantHistoryWrite = vi.fn(server.client.assistantHistoryWrite.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistory, assistantHistoryWrite });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const other = await history.chats.create(), choice = new AbortController();
  assistantHistory.mockClear();
  assistantHistory.mockReturnValueOnce(Promise.withResolvers<never>().promise);
  if (earlier !== 'New chat') assistantHistoryWrite.mockResolvedValueOnce({ state: 'refused', code: 'ASSISTANT_CONVERSATION_STALE' });
  const replaced = Promise.allSettled([earlier === 'New chat' ? history.chats.create(choice.signal) : history.chats.select?.(other.id, choice.signal)]);
  await vi.waitFor(() => expect(assistantHistory).toHaveBeenCalledTimes(1));
  choice.abort();
  await history.chats.select?.(own);
  expect(await replaced).toMatchObject([{ status: 'rejected' }]);
  expect(history.chats.selectedId?.()).toBe(own);
  expect((await openWindow()).chats.selectedId?.()).toBe(own);
});

it.each(['conversation', 'list'])('opens newer choices while the %s answer of a replaced selection is held, then ignores that answer', async answer => {
  const held = new Map<string, Promise<void>>(), arrival = Promise.withResolvers<void>();
  const serve = async <Value>(kind: string, served: Promise<Value>) => {
    const wait = held.get(kind);
    held.delete(kind);
    const value = await served;
    await wait;
    return value;
  };
  const { client } = server;
  const history = await openWindow({
    ...client,
    assistantHistory: signal => serve('list', client.assistantHistory(signal)),
    assistantConversation: (id, signal) => serve('conversation', client.assistantConversation(id, signal)),
  });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const created = await history.chats.create();
  const choice = new AbortController();
  held.set(answer, arrival.promise);
  const late = Promise.allSettled([history.chats.select?.(own, choice.signal)]);
  await vi.waitFor(() => expect(held.size).toBe(0));
  expect(history.chats.selectedId?.()).toBe(created.id);
  choice.abort();
  await history.chats.select?.(own);
  expect(history.chats.selectedId?.()).toBe(own);
  await history.chats.select?.(created.id);
  const view = history.chats.version?.(), revision = history.revision(own);
  arrival.resolve();
  expect(await late).toMatchObject([{ status: 'rejected' }]);
  expect(history.chats.version?.()).toBe(view);
  expect(history.chats.selectedId?.()).toBe(created.id);
  expect(history.revision(own)).toBe(revision);
});

it('does not reload the chats for a refusal that arrives after the selection was replaced', async () => {
  const assistantHistory = vi.fn(server.client.assistantHistory.bind(server.client));
  const assistantHistoryWrite = vi.fn(server.client.assistantHistoryWrite.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistory, assistantHistoryWrite });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const choice = new AbortController();
  assistantHistoryWrite.mockImplementationOnce(async () => {
    choice.abort();
    return { state: 'refused', code: 'ASSISTANT_CONVERSATION_STALE' };
  });
  assistantHistory.mockClear();
  await expect(history.chats.select?.(own, choice.signal)).rejects.toThrow(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
  expect(assistantHistory).not.toHaveBeenCalled();
});

it('keeps checking a typed answer against the displayed revision of a chat that changed elsewhere', async () => {
  const first = await openWindow();
  const own = first.chats.selectedId?.();
  assert.ok(own);
  const displayed = first.revision(own);
  const second = await openWindow();
  await second.chats.rename(own, 'Changed elsewhere');
  await first.poll();
  expect(first.revision(own)).toBe(displayed);
});

it('keeps the newer attention count when an older list answer arrives last', async () => {
  const assistantHistory = vi.fn(server.client.assistantHistory.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistory });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const list = await server.client.assistantHistory();
  const before = assistantNeeds.get();
  const held = Promise.withResolvers<typeof list>();
  assistantHistory.mockReturnValueOnce(held.promise);
  assistantHistory.mockResolvedValueOnce({ ...list, needsYou: 2 });
  const refreshing = history.refresh(own);
  const reading = history.poll();
  held.resolve({ ...list, needsYou: 1 });
  await refreshing;
  await reading;
  expect(assistantNeeds.get() - before).toBe(2);
  assistantNeeds.reportProposals(0);
});

it('reads the list and opens another chat after a conversation request that never answers', async () => {
  const assistantConversation = vi.fn(server.client.assistantConversation.bind(server.client));
  const history = await openWindow({ ...server.client, assistantConversation });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 1000);
  assistantConversation.mockReturnValueOnce(Promise.withResolvers<never>().promise);
  const creating = expect(history.chats.create()).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(0);
  const reading = history.poll();
  const opening = history.chats.select?.(own);
  await vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS);
  await creating;
  expect(await reading).toBe(true);
  await opening;
  expect(history.chats.read()).toHaveLength(2);
  expect(history.chats.selectedId?.()).toBe(own);
});

it('cancels the running list read at once and never sends the queued ones when the window closes', async () => {
  const closing = new AbortController();
  const signals: AbortSignal[] = [];
  let reply = () => server.client.assistantHistory();
  const assistantHistory = (signal?: AbortSignal) => {
    assert.ok(signal);
    signals.push(signal);
    return reply();
  };
  const history = await openWindow({ ...server.client, assistantHistory }, closing.signal);
  reply = () => Promise.withResolvers<never>().promise;
  signals.splice(0);
  const settled = Promise.allSettled([history.poll(), history.poll()]);
  await vi.waitFor(() => expect(signals).toHaveLength(1));
  expect(signals[0]?.aborted).toBe(false);
  closing.abort();
  expect(signals[0]?.aborted).toBe(true);
  expect((await settled).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  expect(signals).toHaveLength(1);
});
