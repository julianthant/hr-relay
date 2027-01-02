// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import type { AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { useAssistantController, watchToast } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { historyChats } from '../../../../src/dashboard/surfaces/assistant/assistant-history-chats.js';
import { createAssistantHistory, useAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { createHistoryStore, refresh } from '../../../../src/dashboard/surfaces/assistant/assistant-history-store.js';
import { assistantNeeds } from '../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js';
import { DashboardAccessContext } from '../../../../src/dashboard/state/client-context-model.js';
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, ASSISTANT_FAILURES, AssistantModelPreferenceViewSchema, AssistantRunWatchEventSchema, type AssistantRunWatchEvent } from '../../../../src/models/dashboard/assistant.js';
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
  history = await open(); await mount(history);
  await act(async () => { await history.poll(); });
  assert.equal(toasts.length, 3, 'a reload repeats nothing');
  server.close();
});

it.each(['cancel', 'fail', 'refresh', 'newer revision', 'accept'])('waits for the selected transcript before reporting attention and watch events with %s', async outcome => {
  const server = assistantHistoryServer(), { client } = server;
  const assistantHistory = vi.fn(client.assistantHistory.bind(client));
  const assistantConversation = vi.fn(client.assistantConversation.bind(client));
  try {
    const store = createHistoryStore({ ...client, assistantHistory, assistantConversation }, server.profileId, new AbortController().signal);
    const chats = historyChats(store), { id } = await chats.create(), open = await chats.create(), choice = new AbortController();
    const seenKey = 'relay-assistant-watch-seen:' + server.profileId, seen = localStorage.getItem(seenKey);
    const receive = vi.fn(), needs = assistantNeeds.get(), notice = event('finished', 'Run finished', id);
    store.watch.onWatch(receive);
    const listed = Promise.withResolvers<void>();
    const held = Promise.withResolvers<Awaited<ReturnType<typeof assistantConversation>>>();
    assistantConversation.mockReturnValueOnce(held.promise);
    assistantHistory.mockImplementationOnce(async () => {
      const list = await client.assistantHistory();
      listed.resolve();
      return { ...list, needsYou: 1, watchEvents: [notice] };
    });
    const pending = Promise.allSettled([chats.select?.(id, choice.signal)]);
    await listed.promise;
    await store.lists;
    assert.equal(chats.selectedId?.(), open.id);
    assert.equal(assistantNeeds.get(), needs);
    assert.equal(localStorage.getItem(seenKey), seen);
    assert.equal(receive.mock.calls.length, 0);
    if (outcome === 'cancel') choice.abort();
    if (outcome === 'refresh') await refresh(store, open.id);
    if (outcome === 'fail') held.reject(Error('offline'));
    else {
      const transcript = await client.assistantConversation(id);
      if (outcome === 'newer revision') {
        const saved = await client.assistantHistoryWrite({ operation: 'select', conversationId: id, expectedRevision: transcript.revision });
        assert.deepEqual(saved, { state: 'saved', conversationId: id, revision: transcript.revision + 1 });
        await refresh(store, open.id);
      }
      held.resolve(transcript);
    }
    const accepted = outcome === 'refresh' || outcome === 'accept';
    assert.equal((await pending)[0].status, accepted ? 'fulfilled' : 'rejected');
    assert.equal(chats.selectedId?.(), accepted ? id : open.id);
    assert.equal(assistantNeeds.get(), outcome === 'accept' ? needs + 1 : needs);
    assert.equal(localStorage.getItem(seenKey), outcome === 'accept' ? JSON.stringify([notice.id]) : seen);
    assert.deepEqual(receive.mock.calls, outcome === 'accept' ? [[[notice]]] : []);
  } finally {
    assistantNeeds.reportProposals(0);
    server.close();
  }
});

it('says chats could not load only until a later read succeeds', async () => {
  const server = assistantHistoryServer();
  let down = false;
  const client = { ...server.client, async assistantHistory(signal?: AbortSignal) {
    if (down) throw new Error('synthetic lost read');
    return server.client.assistantHistory(signal);
  } };
  const history = await createAssistantHistory(client, sessionStorage, server.profileId, new AbortController().signal);
  down = true;
  await assert.rejects(history.poll(), /synthetic lost read/u);
  assert.equal(history.notice(), ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  down = false;
  await history.poll();
  assert.equal(history.notice(), '');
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

it('keeps History pending through rapid access recovery and rejects stale store actions', async () => {
  const server = assistantHistoryServer();
  const writes = vi.fn(server.client.assistantHistoryWrite.bind(server.client));
  try {
    await server.client.assistantHistoryWrite({ operation: 'create', conversationId: randomUUID(), title: 'Synthetic saved chat' });
    const list = await server.client.assistantHistory();
    const revoked = Promise.withResolvers<typeof list>(), recovered = Promise.withResolvers<typeof list>();
    const historyReads = [Promise.resolve(list), revoked.promise, recovered.promise];
    const signals: (AbortSignal | undefined)[] = [];
    const conversation = vi.fn(server.client.assistantConversation.bind(server.client));
    const assistantRespond = vi.fn<AssistantQueries['assistantRespond']>(async () => {
      throw new Error('History recovery must not send a chat turn');
    });
    const client = { ...server.client, assistantRespond, assistantHistoryWrite: writes, assistantConversation: conversation,
      assistantModelPreference: async () => AssistantModelPreferenceViewSchema.parse({ profileId: server.profileId, epoch: 1, revision: 0,
        preference: { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } }),
      assistantHistory(signal?: AbortSignal) {
        signals.push(signal);
        return historyReads.shift() ?? server.client.assistantHistory();
      },
    };
    let latest: ReturnType<typeof useAssistantHistory> | undefined;
    const snapshot = () => latest;
    function Probe() {
      latest = useAssistantHistory(client, true, server);
      return null;
    }
    root = createRoot(document.createElement('div'));
    const render = (value: 'installed' | 'unavailable') => act(async () => {
      root?.render(createElement(DashboardAccessContext.Provider, { value }, createElement(Probe)));
    });
    await render('installed');
    await vi.waitFor(() => assert.ok(snapshot()?.store));
    const installed = snapshot()?.store;
    assert.ok(installed);
    await render('unavailable');
    await vi.waitFor(() => assert.equal(signals.length, 2));
    assert.equal(signals[0]?.aborted, true);
    await render('installed');
    await vi.waitFor(() => assert.equal(signals.length, 3));
    assert.equal(signals[1]?.aborted, true);
    assert.equal(snapshot()?.pending, true);
    assert.equal(snapshot()?.store, undefined);
    await assert.rejects(installed.chats.create(), { name: 'AbortError' });
    assert.equal(writes.mock.calls.length, 0);

    await act(async () => revoked.resolve(list));
    assert.equal(conversation.mock.calls.length, 1);
    assert.equal(snapshot()?.pending, true);
    assert.equal(snapshot()?.store, undefined);
    await act(async () => recovered.resolve(list));
    await vi.waitFor(() => assert.ok(snapshot()?.store));
    const fresh = snapshot()?.store;
    assert.ok(fresh);
    assert.notEqual(fresh, installed);
    assert.equal(snapshot()?.pending, false);
    await act(async () => { await fresh.chats.create(); });
    assert.equal(writes.mock.calls.length, 1);
    assert.equal(writes.mock.calls[0]?.[1]?.aborted, false);
    assert.equal(assistantRespond.mock.calls.length, 0);
  } finally {
    server.close();
  }
});
