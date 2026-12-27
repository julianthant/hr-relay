// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readDeadlineExpired, SETTINGS_READ_DEADLINE_MS } from '../../../../src/dashboard/client/read-deadline.js';
import { createListReads } from '../../../../src/dashboard/surfaces/assistant/assistant-chat-reads-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { createAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { historyFor } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-state.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';
import { ASSISTANT_CHAT_TTL_MS, ASSISTANT_FAILURES, AssistantM1ConversationWireSchema } from '../../../../src/models/dashboard/assistant.js';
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
  await second.chats.remove(created.id);
  await first.poll();
  expect(titles(first)).toEqual(['New chat']);
});

it('opens a loaded chat when the open one was deleted in a second window', async () => {
  const first = await openWindow();
  const own = first.chats.selectedId?.();
  assert.ok(own);
  const second = await openWindow();
  const created = await second.chats.create();
  await second.chats.remove(own);
  await first.poll();
  expect(first.chats.selectedId?.()).toBe(created.id);
  expect(first.has(created.id)).toBe(true);
  expect(first.has(own)).toBe(false);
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

it.each(['resolve', 'reject'])('discards a held history list after panel close on %s', async result => {
  const assistantHistory = vi.fn(server.client.assistantHistory.bind(server.client));
  const assistantConversation = vi.fn(server.client.assistantConversation.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistory, assistantConversation });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const second = await openWindow();
  const replacement = await second.chats.create();
  await second.chats.remove(own);
  const list = await server.client.assistantHistory();
  const held = Promise.withResolvers<typeof list>();
  const started = Promise.withResolvers<AbortSignal>();
  assistantConversation.mockClear();
  assistantHistory.mockImplementationOnce(signal => {
    assert.ok(signal);
    started.resolve(signal);
    return held.promise;
  });
  const heard = vi.fn();
  history.subscribe(heard);
  const read = vi.fn(history.poll);
  const close = createListReads({ read, timer: () => assert.fail('unexpected list retry') })(true, undefined);
  const signal = await started.promise;
  expect(signal.aborted).toBe(false);
  close();
  if (result === 'resolve') held.resolve(list);
  else held.reject(new Error('late failure'));
  await expect(read.mock.results[0]?.value).rejects.toMatchObject({ name: 'AbortError' });
  expect(signal.aborted).toBe(true);
  expect(assistantConversation).not.toHaveBeenCalled();
  expect(heard).not.toHaveBeenCalled();
  expect(history.notice()).toBe('');
  expect(history.chats.selectedId?.()).toBe(own);
  expect(history.has(own)).toBe(true);
  await history.poll();
  expect(history.chats.selectedId?.()).toBe(replacement.id);
  expect(history.has(replacement.id)).toBe(true);
});

it('skips a superseded queued panel poll between required history reads', async () => {
  const assistantHistory = vi.fn(server.client.assistantHistory.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistory });
  const list = await server.client.assistantHistory();
  const held = Promise.withResolvers<typeof list>();
  const started = Promise.withResolvers<void>();
  assistantHistory.mockClear().mockImplementationOnce(() => {
    started.resolve();
    return held.promise;
  });
  const first = history.poll();
  await started.promise;
  const panel = new AbortController();
  const obsolete = history.poll(panel.signal);
  const next = history.poll();
  panel.abort(new Error('panel closed'));
  const rejected = expect(obsolete).rejects.toBe(panel.signal.reason);
  held.resolve(list);
  await rejected;
  expect(await first).toBe(true);
  expect(await next).toBe(true);
  expect(assistantHistory).toHaveBeenCalledTimes(2);
  expect(history.notice()).toBe('');
});

it('aborts a missing conversation on panel close without replacing the selected chat', async () => {
  const assistantConversation = vi.fn(server.client.assistantConversation.bind(server.client));
  const history = await openWindow({ ...server.client, assistantConversation });
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const second = await openWindow();
  const replacement = await second.chats.create();
  await second.chats.remove(own);
  const chat = await server.client.assistantConversation(replacement.id);
  const held = Promise.withResolvers<typeof chat>();
  const started = Promise.withResolvers<AbortSignal>();
  assistantConversation.mockImplementationOnce((id, signal) => {
    assert.equal(id, replacement.id);
    assert.ok(signal);
    started.resolve(signal);
    return held.promise;
  });
  const panel = new AbortController();
  const reading = history.poll(panel.signal);
  const signal = await started.promise;
  panel.abort(new Error('panel closed'));
  held.resolve(chat);
  await expect(reading).rejects.toBe(panel.signal.reason);
  expect(signal.aborted).toBe(true);
  expect(history.chats.selectedId?.()).toBe(own);
  expect(history.has(replacement.id)).toBe(false);
  expect(history.notice()).toBe('');
});

it('gives a replacement panel its own deadline immediately after cancellation', async () => {
  const assistantHistory = vi.fn(server.client.assistantHistory.bind(server.client));
  const history = await openWindow({ ...server.client, assistantHistory });
  vi.useFakeTimers();
  assistantHistory.mockClear().mockReturnValue(Promise.withResolvers<never>().promise);
  const closing = new AbortController();
  const panel = new AbortController();
  const settled = Promise.allSettled([history.poll(closing.signal), history.poll(panel.signal)]);
  await vi.advanceTimersByTimeAsync(0);
  expect(assistantHistory).toHaveBeenCalledTimes(1);
  const reason = new Error('panel closed');
  closing.abort(reason);
  await vi.advanceTimersByTimeAsync(0);
  expect(assistantHistory).toHaveBeenCalledTimes(2);
  expect(history.notice()).toBe('');
  await vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS);
  const [cancelled, expired] = await settled;
  assert.equal(cancelled.status, 'rejected');
  expect(cancelled.reason).toBe(reason);
  assert.equal(expired.status, 'rejected');
  expect(readDeadlineExpired(expired.reason)).toBe(true);
  expect(panel.signal.aborted).toBe(false);
  expect(history.notice()).toBe(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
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
  await first.chats.remove(own);
  expect(first.has(own)).toBe(false);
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
  let observed = history.needsYou();
  const assistantNeeds = { get: () => observed };
  const unsubscribe = history.subscribe(() => { observed = history.needsYou(); });
  const before = assistantNeeds.get();
  const held = Promise.withResolvers<typeof list>();
  assistantHistory.mockReturnValueOnce(held.promise);
  assistantHistory.mockResolvedValueOnce({ ...list, needsYou: 2 });
  const refreshing = history.refresh(own);
  const reading = history.poll();
  held.resolve({ ...list, needsYou: 1 });
  await refreshing;
  await reading;
  unsubscribe();
  expect(assistantNeeds.get() - before).toBe(2);
  expect(history.needsYou() - before).toBe(2);
  const other = await openWindow();
  expect(other.needsYou()).toBe(0);
  expect(history.needsYou()).toBe(2);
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

it('reuses the first read of a newly selected chat once and refreshes a cached controller on return', async () => {
  const first = await openWindow();
  const original = first.chats.selectedId?.();
  assert.ok(original);
  const second = await openWindow();
  const other = await second.chats.create();
  await first.poll();
  expect(first.has(other.id)).toBe(false);
  await first.chats.select?.(other.id);
  expect(first.takeFresh(other.id)).toEqual({ changes: undefined });
  expect(first.takeFresh(other.id)).toBeUndefined();
  await first.chats.select?.(original);
  await first.chats.select?.(other.id);
  expect(first.takeFresh(other.id)).toBeUndefined();
});

it('restores stopped work and its run link on the first selection of an idle chat', async () => {
  const first = await openWindow();
  const id = first.chats.selectedId?.();
  assert.ok(id);
  await first.local(id, 'Check both requests.');
  await first.chats.create();
  const assistantConversation = vi.fn(server.client.assistantConversation.bind(server.client));
  const history = await openWindow({ ...server.client, assistantConversation });
  assert.equal(history.has(id), false);
  const runId = crypto.randomUUID();
  const parts = [
    { kind: 'session', runId, label: 'Avery Sample', meta: 'Person Lookup' },
    { kind: 'text', runs: [{ kind: 'plain', text: 'Stopped before the second lookup.' }] },
  ];
  assistantConversation.mockClear();
  assistantConversation.mockResolvedValueOnce(AssistantM1ConversationWireSchema.parse({
    ...await server.client.assistantConversation(id), turnQueue: { revision: 1, activeId: null, items: [] },
    chain: { id: crypto.randomUUID(), state: 'stopped', parts },
    sessions: [{ runId, label: 'Avery Sample', workflow: 'Person Lookup', target: { kind: 'run', runId, day: '2026-01-05', section: 'logs' } }],
  }));
  await history.chats.select?.(id);
  const state = history.read(id);
  assert.deepEqual(state?.messages.map(message => message.parts).filter(Boolean), [parts]);
  assert.equal(state?.sessions?.[0]?.target.runId, runId);
  expect(assistantConversation).toHaveBeenCalledTimes(1);
});

it('keeps stopped work once through first selection, queue restore, progress and a matching reply', async () => {
  const first = await openWindow();
  const id = first.chats.selectedId?.();
  assert.ok(id);
  await first.local(id, 'Check both requests.');
  await first.chats.create();
  const base = await server.client.assistantConversation(id);
  const stopped = (text: string) => AssistantM1ConversationWireSchema.parse({
    ...base, turnQueue: { revision: 1, activeId: null, items: [] },
    chain: { id: crypto.randomUUID(), state: 'stopped', parts: [{ kind: 'text', runs: [{ kind: 'plain', text }] }] },
  });
  const earlier = 'Stopped before the second lookup.';
  const later = 'Stopped before the report.';
  let view = stopped(earlier);
  const reply = Promise.withResolvers<ScriptedReply>();
  const client = resultClient({ ...server.client, assistantConversation: async () => view, assistantRespond: () => reply.promise });
  const history = await openWindow({ ...server.client, assistantConversation: async chat => chat === id ? view : server.client.assistantConversation(chat) });
  assert.equal(history.has(id), false);
  await history.chats.select?.(id);
  const controller = createAssistantController(client, { authority: 'selected' }, historyFor(history, id));
  const signal = new AbortController().signal;
  function check(...expected: string[]) {
    const { messages } = controller.snapshot();
    assert.equal(new Set(messages.map(message => message.id)).size, messages.length);
    assert.deepEqual(messages.filter(message => message.parts).map(message => message.text), expected);
  }
  check(earlier);
  await controller.readProgress(signal);
  check(earlier);
  await controller.followQueue(signal);
  check(earlier);
  controller.action({ type: 'edit', value: 'Prepare a report.' });
  controller.action({ type: 'send' });
  await controller.readProgress(signal);
  check(earlier);
  view = stopped(later);
  await controller.readProgress(signal);
  check(earlier, later);
  reply.resolve({ state: 'answered', text: later });
  await vi.waitFor(() => assert.equal(controller.snapshot().turn.state, 'idle'));
  check(earlier, later);
  assert.match(controller.snapshot().messages.at(-1)?.id ?? '', /^assistant-/);
});
