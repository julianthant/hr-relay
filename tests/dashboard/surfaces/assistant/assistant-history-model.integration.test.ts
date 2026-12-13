// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, it } from 'vitest';
import { useAssistantController, watchToast } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { AssistantRunWatchEventSchema, type AssistantRunWatchEvent } from '../../../../src/models/dashboard/assistant.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';
import { resultClient } from '../../../support/helpers/dashboard/assistant-served-client.js';

let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); document.body.replaceChildren(); localStorage.clear(); });

const event = (state: AssistantRunWatchEvent['state'], title: string, conversationId: string) => AssistantRunWatchEventSchema.parse({
  id: randomUUID(), conversationId, state, at: new Date().toISOString(), title,
  target: { kind: 'run', runId: randomUUID(), day: '2026-11-30', section: 'logs' } });

it('shows one toast per watch event, sticky only when it needs the operator, and never again after a reload', async () => {
  const server = assistantHistoryServer(), served: AssistantRunWatchEvent[] = [];
  const client = { ...server.client, async assistantHistory(signal?: AbortSignal) { return { ...(await server.client.assistantHistory(signal)), watchEvents: [...served] }; } };
  const open = () => createAssistantHistory(client, sessionStorage, server.profileId, new AbortController().signal);
  const toasts: ReturnType<typeof watchToast>[] = [];
  const toast = (input: ReturnType<typeof watchToast>) => { toasts.push(input); return 'toast'; };
  let history = await open();
  const chat = history.chats.read()[0]?.id; assert.ok(chat);
  const mount = async (store: typeof history) => {
    function Harness() {
      const client = resultClient({ assistantRespond: async () => ({ state: 'answered' as const }) });
      useAssistantController(client, 1, { shellMounted: false, chatId: chat, history: store, toast });
      return null;
    }
    await act(async () => root?.unmount());
    const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => root?.render(createElement(Harness)));
  };
  await mount(history);
  assert.equal(toasts.length, 0, 'the first read of a profile shows none of its earlier events');
  served.push(event('finished', 'Separations #4 finished', chat), event('failed', 'Separations #5 failed', chat), event('needs-you', 'Separations #6 needs you', chat));
  await act(async () => { await history.poll(); await history.poll(); });
  assert.deepEqual(toasts.map(({ tone, title, sticky }) => [tone, title, sticky === true]), [
    ['success', 'Separations #4 finished', false], ['danger', 'Separations #5 failed', false], ['warning', 'Separations #6 needs you', true]]);
  assert.ok(toasts.every(item => (item.description ?? '').length > 0));
  history = await open(); await mount(history);
  await act(async () => { await history.poll(); });
  assert.equal(toasts.length, 3, 'a reload repeats nothing');
  server.close();
});

it('holds an event that arrives before the toast is bound and hands it over once', async () => {
  const server = assistantHistoryServer(), served: AssistantRunWatchEvent[] = [];
  const client = { ...server.client, async assistantHistory(signal?: AbortSignal) { return { ...(await server.client.assistantHistory(signal)), watchEvents: [...served] }; } };
  const history = await createAssistantHistory(client, sessionStorage, server.profileId, new AbortController().signal);
  const chat = history.chats.read()[0]?.id; assert.ok(chat);
  served.push(event('finished', 'Early run finished', chat));
  await history.poll();
  const got: string[] = [];
  history.onWatch(events => got.push(...events.map(item => item.title)))();
  assert.deepEqual(got, ['Early run finished']);
  history.onWatch(events => got.push(...events.map(item => item.title)));
  assert.equal(got.length, 1);
  server.close();
});
