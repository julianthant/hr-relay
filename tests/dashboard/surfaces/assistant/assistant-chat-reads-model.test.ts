// @vitest-environment jsdom
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRowStore } from '../../../../src/dashboard/client/index.js';
import { createChatReads, createListReads } from '../../../../src/dashboard/surfaces/assistant/assistant-chat-reads-model.js';
import type { AssistantState } from '../../../../src/dashboard/surfaces/assistant/assistant-model.js';
import { ASSISTANT_MODEL_COMMAND, AssistantSessionViewSchema } from '../../../../src/models/dashboard/assistant.js';
import { RunIdSchema } from '../../../../src/rules/identity/ids.js';

const chatId = randomUUID();
const firstServer = randomUUID();
const idle: AssistantState['turnQueue'] = { revision: 1, activeId: null, items: [] };
const waiting: AssistantState['turnQueue'] = { revision: 2, activeId: randomUUID(), items: [] };
let visibility: DocumentVisibilityState;
let stop: (() => void) | undefined;

function world() {
  const listeners = new Set<() => void>();
  let state: AssistantState = { draft: '', messages: [], sequence: 0, turn: { state: 'idle' }, turnQueue: idle };
  const rows = createRowStore();
  const chats = new Map<string, number>();
  const read = vi.fn<(signal: AbortSignal) => Promise<unknown>>(async () => ({}));
  const list = createListReads({ read, timer: run => setTimeout(run, 2000) });
  const start = createChatReads({ chatId, snapshot: () => state, read, timer: run => setTimeout(run, 2000),
    subscribe: listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    } });
  const publish = (next: Partial<AssistantState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  return {
    read,
    publish,
    open: (open: boolean) => { stop = start(open, rows); },
    follow: (open: boolean) => { stop = list(open, rows); },
    row: (change: number, id = chatId, serverId = firstServer) => {
      chats.set(id, change);
      const changed = [...chats].map(([key, at]) => ({ id: key, change: at }));
      rows.apply([{ model: 'assistant', key: 'chats', value: { state: 'available', value: { serverId, change, chats: changed } } }]);
    },
    queue: (turnQueue: AssistantState['turnQueue']) => { publish({ turnQueue }); },
  };
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const show = (next: DocumentVisibilityState) => {
  visibility = next;
  document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.useFakeTimers();
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('reads work started in another window with the panel closed, and keeps no timer in an idle chat', async () => {
  const chat = world();
  chat.open(false);
  chat.row(1);
  await pass(0);
  chat.read.mockClear();
  chat.row(2, randomUUID());
  await pass(10_000);
  expect(chat.read).not.toHaveBeenCalled();
  chat.row(3);
  await pass(10_000);
  expect(chat.read).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['silent', 'lost'])('reads a waiting reply every 2 seconds on a %s stream until the reply ends', async stream => {
  const chat = world();
  if (stream === 'silent') chat.row(1);
  chat.open(false);
  await pass(0);
  chat.read.mockClear();
  chat.queue(waiting);
  await pass(1999);
  expect(chat.read).not.toHaveBeenCalled();
  await pass(4001);
  expect(chat.read).toHaveBeenCalledTimes(3);
  chat.queue(idle);
  expect(vi.getTimerCount()).toBe(0);
});

it('reads a started run until its link is served, then keeps no timer', async () => {
  const chat = world();
  const runId = RunIdSchema.parse(randomUUID());
  chat.open(false);
  chat.publish({ messages: [{ id: 'reply', role: 'assistant', text: '', parts: [{ kind: 'session', runId, label: 'Sample, Avery', meta: 'Person Lookup' }] }] });
  await pass(2000);
  expect(chat.read).toHaveBeenCalledTimes(2);
  chat.publish({ sessions: [AssistantSessionViewSchema.parse({ runId, label: 'Sample, Avery', workflow: 'Person Lookup', target: { kind: 'run', runId, day: '2026-01-05', section: 'logs' } })] });
  expect(vi.getTimerCount()).toBe(0);
});

it('never holds two reads at once and reads again when the chat changed meanwhile', async () => {
  const chat = world();
  const first = Promise.withResolvers<unknown>();
  chat.read.mockReturnValueOnce(first.promise);
  chat.queue(waiting);
  chat.open(true);
  chat.row(1);
  chat.row(2);
  await pass(10_000);
  expect(chat.read).toHaveBeenCalledTimes(1);
  first.resolve({});
  await pass(0);
  expect(chat.read).toHaveBeenCalledTimes(2);
});

it('holds a change that arrives while the window is hidden and reads it once on return', async () => {
  const chat = world();
  chat.open(false);
  show('hidden');
  chat.row(1);
  chat.row(2);
  await pass(10_000);
  expect(chat.read).not.toHaveBeenCalled();
  show('visible');
  await pass(10_000);
  expect(chat.read).toHaveBeenCalledTimes(1);
});

it('defers a failed idle chat read until the panel opens', async () => {
  const chat = world();
  chat.read.mockRejectedValueOnce(new Error('offline'));
  chat.open(false);
  chat.row(1);
  await pass(0);
  expect(vi.getTimerCount()).toBe(0);
  show('hidden');
  show('visible');
  await pass(4000);
  expect(chat.read).toHaveBeenCalledTimes(1);
  stop?.();
  chat.open(true);
  await pass(0);
  expect(chat.read).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('tries a failed read of a change again until it succeeds', async () => {
  const chat = world();
  chat.read.mockRejectedValueOnce(new Error('offline'));
  chat.open(false);
  chat.row(1);
  chat.queue(waiting);
  await pass(2000);
  chat.queue(idle);
  expect(chat.read).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('reads the open chat again after a server restart, although its number is the same', async () => {
  const chat = world();
  chat.open(false);
  chat.row(1);
  await pass(0);
  chat.read.mockClear();
  chat.row(1);
  await pass(10_000);
  expect(chat.read).not.toHaveBeenCalled();
  chat.row(1, chatId, randomUUID());
  await pass(10_000);
  expect(chat.read).toHaveBeenCalledTimes(1);
});

it('reads the chat list once for a change to any chat, holds it while hidden, and keeps no timer', async () => {
  const list = world();
  list.follow(false);
  await pass(60_000);
  expect(list.read).not.toHaveBeenCalled();
  list.row(1, randomUUID());
  await pass(60_000);
  expect(list.read).toHaveBeenCalledTimes(1);
  show('hidden');
  list.row(2, randomUUID());
  await pass(60_000);
  expect(list.read).toHaveBeenCalledTimes(1);
  show('visible');
  await pass(60_000);
  expect(list.read).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('reads again on return if the only outstanding read began before the window hid', async () => {
  const chat = world();
  const first = Promise.withResolvers<unknown>();
  chat.read.mockReturnValueOnce(first.promise);
  chat.open(true);
  show('hidden');
  show('visible');
  expect(chat.read).toHaveBeenCalledTimes(1);
  first.resolve({});
  await pass(0);
  expect(chat.read).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

const readers = [{ name: 'chat', start: 'open' }, { name: 'list', start: 'follow' }] as const;

it.each(readers)('leaves a failed open $name idle until a visible change or reopen', async ({ start }) => {
  const reader = world();
  reader.read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
  reader[start](true);
  await pass(10_000);
  expect(reader.read).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  show('hidden');
  reader.row(1);
  reader.row(2);
  await pass(10_000);
  expect(reader.read).toHaveBeenCalledTimes(1);
  show('visible');
  await pass(10_000);
  expect(reader.read).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
  stop?.();
  reader[start](false);
  await pass(4000);
  expect(reader.read).toHaveBeenCalledTimes(2);
  stop?.();
  reader[start](true);
  await pass(4000);
  expect(reader.read).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(readers)('drops an interrupted idle $name read and its visibility refresh on close', async ({ start }) => {
  const reader = world();
  const flight = Promise.withResolvers<unknown>();
  reader.read.mockReturnValueOnce(flight.promise);
  reader[start](true);
  show('hidden');
  stop?.();
  expect(reader.read.mock.calls[0]?.[0].aborted).toBe(true);
  reader[start](false);
  show('visible');
  flight.resolve(undefined);
  await pass(10_000);
  expect(reader.read).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  stop?.();
  reader[start](true);
  await pass(4000);
  expect(reader.read).toHaveBeenCalledTimes(2);
});

it.each(readers)('does not restart an idle $name read on close but completes a changed revision', async ({ start }) => {
  const reader = world();
  const idleRead = Promise.withResolvers<unknown>();
  const changedRead = Promise.withResolvers<unknown>();
  reader.read.mockReturnValueOnce(idleRead.promise).mockReturnValueOnce(changedRead.promise);
  reader[start](true);
  stop?.();
  reader[start](false);
  idleRead.resolve({});
  await pass(4000);
  expect(reader.read).toHaveBeenCalledTimes(1);
  stop?.();
  reader.row(1);
  reader[start](true);
  expect(reader.read).toHaveBeenCalledTimes(2);
  stop?.();
  reader[start](false);
  changedRead.resolve({});
  await pass(4000);
  expect(reader.read).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps following a deferred change through a failed read while a model command waits', async () => {
  const chat = world();
  chat.publish({ turn: { state: 'waiting', requestId: 1, prompt: ASSISTANT_MODEL_COMMAND } });
  chat.read.mockResolvedValueOnce('deferred').mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('deferred');
  chat.open(true);
  await pass(0);
  expect(chat.read).toHaveBeenCalledTimes(1);
  stop?.();
  chat.open(false);
  await pass(2000);
  expect(chat.read).toHaveBeenCalledTimes(3);
  chat.publish({ turn: { state: 'unknown', requestId: 1, prompt: ASSISTANT_MODEL_COMMAND } });
  await pass(6000);
  expect(chat.read).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps an idle read failure idle when an unrelated model command starts', async () => {
  const chat = world();
  chat.read.mockRejectedValueOnce(new Error('offline'));
  chat.open(true);
  await pass(0);
  chat.publish({ turn: { state: 'waiting', requestId: 1, prompt: ASSISTANT_MODEL_COMMAND } });
  await pass(6000);
  expect(chat.read).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('reads a deferred revision after the model command settles to unknown before the retry', async () => {
  const chat = world();
  chat.publish({ turn: { state: 'waiting', requestId: 1, prompt: ASSISTANT_MODEL_COMMAND } });
  chat.read.mockResolvedValueOnce('deferred').mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
  chat.row(1);
  chat.open(false);
  await pass(2000);
  expect(chat.read).toHaveBeenCalledTimes(2);
  chat.publish({ turn: { state: 'unknown', requestId: 1, prompt: ASSISTANT_MODEL_COMMAND } });
  await pass(1999);
  expect(chat.read).toHaveBeenCalledTimes(2);
  await pass(1);
  expect(chat.read).toHaveBeenCalledTimes(3);
  show('hidden');
  stop?.();
  chat.open(true);
  stop?.();
  chat.open(false);
  await pass(6000);
  expect(chat.read).toHaveBeenCalledTimes(3);
  show('visible');
  await pass(6000);
  expect(chat.read).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
});
