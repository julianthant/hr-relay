// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { ASSISTANT_CHAT_TTL_MS, ASSISTANT_FAILURES } from '../../../../src/models/dashboard/assistant.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';

let server: ReturnType<typeof assistantHistoryServer>;
const openWindow = (client = server.client) =>
  createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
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
  expect(await history.poll()).toBeUndefined();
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
