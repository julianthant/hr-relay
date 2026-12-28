// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import type { DashboardClient } from '../../../../src/dashboard/client/index.js';
import { createAssistantHistory } from "../../../../src/dashboard/surfaces/assistant/assistant-history-model.js";
import { assistantHistoryServer } from "../../../support/helpers/dashboard/assistant-history-server.js";
import { ToastProvider, TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { DashboardClientProvider } from '../../../../src/dashboard/state/client-context.js';
import { ChatGptAccountContext } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { assistantOpen } from '../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js';
import { HubShell } from '../../../../src/dashboard/surfaces/shell/hub-shell.js';
import type { AssistantHistoryOperation } from '../../../../src/models/dashboard/assistant.js';
import { assistantAccountPort } from '../../../support/fixtures/dashboard/assistant-story-fixtures.js';
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from '../../../support/fixtures/dashboard/fixture-chatgpt-account.js';
import { createRunJourneyWorld } from '../../../support/helpers/dashboard/run-journey-world.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

async function reentryClient() {
  const relay = await world.open(), { client } = relay;
  await client.readProfileSession();
  const write = client.assistantHistoryWrite?.bind(client), list = client.assistantHistory?.bind(client), read = client.assistantConversation?.bind(client);
  assert.ok(write && list && read);
  const conversationId = crypto.randomUUID(), peer = crypto.randomUUID();
  for (const id of [peer, conversationId]) {
    assert.deepEqual(await write({ operation: 'create', conversationId: id, title: id === peer ? 'Peer' : 'Original' }),
      { state: 'saved', conversationId: id, revision: 1 });
  }
  const initial = await list(), original = await read(conversationId);
  const saved = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const captured = Promise.withResolvers<void>(), observe = Promise.withResolvers<void>(), refreshed = Promise.withResolvers<void>();
  const attempts: AssistantHistoryOperation[] = [];
  let failing = false, failed = false;
  const queries: DashboardClient = {
    ...client,
    async assistantHistoryWrite(operation, signal) {
      attempts.push(operation);
      const result = await write(operation, signal);
      if (attempts.length === 1) {
        assert.deepEqual(result, { state: 'saved', conversationId, revision: 2 });
        saved.resolve();
        await release.promise;
        failing = true;
      }
      return result;
    },
    async assistantHistory(signal) {
      if (failing && !failed) {
        await captured.promise;
        failed = true;
        throw Error('Selection read failed');
      }
      if (!failing) return initial;
      const rows = await list(signal);
      if (failed) refreshed.resolve();
      return rows;
    },
    async assistantConversation(id, signal) {
      if (!failing && id === conversationId) return original;
      const chat = await read(id, signal);
      if (failing && id === conversationId) {
        captured.resolve();
        await observe.promise;
      }
      return chat;
    },
  };
  return { relay, conversationId, peer, queries, list, read, saved, release, observe, refreshed, attempts };
}

it.each(['Select', 'Rename', 'Delete'])('requires fresh History consent for %s after a saved selection loses its list on reentry', async action => {
  const { relay, conversationId, peer, queries, list, read, saved, release, observe, refreshed, attempts } = await reentryClient();
  const connected = FIXTURE_CHATGPT_OCR_AVAILABLE.account;
  assert.ok(connected.state === 'connected');
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  const children = createElement(ChatGptAccountContext.Provider, { value: assistantAccountPort(connected) },
    createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(HubShell, { settingsOpen: false }))));
  const history = () => relay.press(() => host.querySelector('#hub-shell-assistant .hub-slot-header') ?? host.querySelector('#hub-panel-assistant'), /^History$/u);
  const row = () => [...host.querySelectorAll('.hub-chat-row')].find(item => item.querySelector('strong')?.textContent === 'Original') ?? null;
  async function select() {
    const button = row()?.querySelector<HTMLButtonElement>('.hub-chat-open');
    assert.ok(button);
    await act(async () => button.click());
  }
  async function edit() {
    const rename = action === 'Rename';
    await relay.press(row, rename ? /^Rename chat Original$/u : /^Delete chat Original$/u);
    if (rename) await relay.type(() => document, 'Chat title', 'Confirmed');
    await relay.press(() => document, rename ? /^Save$/u : /^Delete$/u);
  }
  const wait = (text: string) => relay.waitFor(() => host.textContent?.includes(text) || undefined, text);
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client: queries, children })));
    await act(async () => assistantOpen.set(true));
    await relay.waitFor(() => host.querySelector('.hub-chat-title:enabled'), 'loaded chat');
    await history();
    await select();
    await saved.promise;
    assert.ok(row()?.isConnected);
    await history();
    await history();
    await select();
    release.resolve();
    await wait('HUB_CHAT_UNAVAILABLE');
    if (action !== 'Select') {
      await edit();
      await wait('This chat changed elsewhere');
    }
    const first = { operation: 'select', conversationId, expectedRevision: 1 };
    assert.deepEqual(attempts, [first]);
    assert.equal((await read(conversationId)).revision, 2);
    await act(async () => {
      observe.resolve();
      document.dispatchEvent(new Event('visibilitychange'));
      await refreshed.promise;
    });
    const target = { conversationId, expectedRevision: 2 };
    if (action === 'Select') {
      await select();
      await relay.waitFor(() => row() ? undefined : host.querySelector('.hub-chat-title:enabled'), 'selected after retry');
    } else {
      await edit();
      await wait(action === 'Rename' ? 'Chat renamed.' : 'Chat deleted.');
    }
    const retry = action === 'Rename' ? { operation: 'rename', ...target, title: 'Confirmed' } : { operation: action === 'Delete' ? 'clear' : 'select', ...target };
    assert.deepEqual(attempts, [first, retry]);
    const rows = await list();
    assert.equal(rows.chats.length, action === 'Delete' ? 1 : 2);
    assert.ok(rows.chats.some(chat => chat.id === peer && chat.title === 'Peer' && chat.revision === 1));
    const stored = rows.chats.find(chat => chat.id === conversationId);
    assert.deepEqual(stored && [stored.title, stored.revision], action === 'Delete' ? undefined : [action === 'Rename' ? 'Confirmed' : 'Original', 3]);
    if (action !== 'Delete') assert.equal(rows.selectedId, conversationId);
  } finally {
    release.resolve();
    observe.resolve();
    await act(async () => root.unmount());
    assistantOpen.set(false);
    host.remove();
  }
});

it.each(['select', 'rename', 'clear', 'local', 'draft'])('keeps a delayed list behind a confirmed %s receipt until a fresh read', async kind => {
  const server = assistantHistoryServer(), { client, writes } = server;
  const captured = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), saved = Promise.withResolvers<void>();
  let delayed = false, fail = false;
  try {
    const history = await createAssistantHistory({
      ...client,
      async assistantHistory() {
        if (fail) throw Error('List unavailable');
        const list = await client.assistantHistory();
        if (delayed) {
          captured.resolve();
          await release.promise;
        }
        return list;
      },
      async assistantConversation(id) {
        if (fail) throw Error('Conversation unavailable');
        return client.assistantConversation(id);
      },
      async assistantHistoryWrite(operation) {
        const result = await client.assistantHistoryWrite(operation);
        if (fail) saved.resolve();
        return result;
      },
    }, sessionStorage, server.profileId, new AbortController().signal);
    const conversationId = history.chats.selectedId?.();
    assert.ok(conversationId && typeof history.chats.select === 'function');
    const before = writes.length, target = { conversationId, expectedRevision: 1 };
    delayed = true;
    const poll = history.poll();
    await captured.promise;
    fail = true;
    if (kind === 'draft') {
      server.repository.apply({ operation: 'rename', ...target, title: 'Other' }, server.now());
      history.draft(conversationId).retain('First draft');
    }
    const operation = async () => {
      if (kind === 'select') return history.chats.select?.(conversationId);
      if (kind === 'rename') return history.chats.rename(conversationId, 'Saved', 1);
      if (kind === 'clear') return history.chats.remove(conversationId, 1);
      if (kind === 'local') return history.local(conversationId, 'Local reply');
    };
    const settled = Promise.allSettled([operation()]);
    await saved.promise;
    release.resolve();
    await poll;
    const [outcome] = await settled;
    assert.equal(outcome.status, kind === 'local' || kind === 'draft' ? 'fulfilled' : 'rejected');
    assert.equal(history.revision(conversationId), 1);
    assert.equal(writes.length, before + 1);
    const stored = server.repository.conversation(conversationId, server.now());
    assert.equal(stored?.revision, kind === 'clear' ? undefined : 2);
    if (kind === 'draft') assert.equal(stored?.composer, 'First draft');
    if (kind === 'rename') assert.equal(stored?.title, 'Saved');
    await assert.rejects(history.chats.select(conversationId), /HUB_CHAT_UNAVAILABLE/u);
    await assert.rejects(history.chats.rename(conversationId, 'Stale', 1), /This chat changed elsewhere/u);
    await assert.rejects(history.chats.remove(conversationId, 1), /This chat changed elsewhere/u);
    await history.local(conversationId, 'Stale reply');
    history.draft(conversationId).retain('Stale draft');
    assert.equal(writes.length, before + 1);
    assert.equal(history.chats.read()[0]?.revision, 1);
    fail = false;
    delayed = false;
    await history.poll();
    if (kind === 'clear') {
      assert.deepEqual(history.chats.read(), []);
      assert.equal(server.repository.conversation(conversationId, server.now()), undefined);
      return;
    }
    await history.refresh(conversationId);
    await history.chats.rename(conversationId, 'Fresh', 2);
    assert.deepEqual(writes.slice(before + 1), [{ operation: 'rename', conversationId, expectedRevision: 2, title: 'Fresh' }]);
    const fresh = await client.assistantConversation(conversationId);
    assert.deepEqual([fresh.title, fresh.revision], ['Fresh', 3]);
    history.draft(conversationId).retain('Fresh draft');
    await history.local(conversationId, 'Fresh reply');
    const messages = await client.assistantConversation(conversationId);
    assert.deepEqual([messages.revision, messages.composer], [4, 'Fresh draft']);
    assert.deepEqual(writes.slice(before + 2), [
      { operation: 'draft', conversationId, draft: 'Fresh draft', composer: 'Fresh draft' },
      { operation: 'local', conversationId, expectedRevision: 3, messageId: messages.messages.at(-1)?.id, text: 'Fresh reply' },
    ]);
  } finally {
    release.resolve();
    server.close();
  }
});

it.each(['wrong row', 'wrong revision', 'wrong result'])('does not advance History consent from a select receipt with %s', async fault => {
  const server = assistantHistoryServer(), { client } = server;
  const attempts: AssistantHistoryOperation[] = [];
  try {
    const history = await createAssistantHistory({
      ...client,
      async assistantHistoryWrite(operation) {
        attempts.push(operation);
        if (operation.operation !== 'select') return client.assistantHistoryWrite(operation);
        const { conversationId } = operation;
        if (fault === 'wrong result') return { state: 'cleared', conversationId, transmissionMayHaveStarted: false };
        return { state: 'saved', conversationId: fault === 'wrong row' ? crypto.randomUUID() : conversationId, revision: fault === 'wrong revision' ? 3 : 2 };
      },
    }, sessionStorage, server.profileId, new AbortController().signal);
    const conversationId = history.chats.selectedId?.();
    assert.ok(conversationId && typeof history.chats.select === 'function');
    const before = attempts.length;
    await assert.rejects(history.chats.select(conversationId), /HUB_CHAT_UNAVAILABLE/u);
    await assert.rejects(history.chats.rename(conversationId, 'Unverified', 2), /This chat changed elsewhere/u);
    await assert.rejects(history.chats.remove(conversationId, 2), /This chat changed elsewhere/u);
    await history.chats.rename(conversationId, 'Original consent', 1);
    assert.deepEqual(attempts.slice(before), [
      { operation: 'select', conversationId, expectedRevision: 1 },
      { operation: 'rename', conversationId, expectedRevision: 1, title: 'Original consent' },
    ]);
    const stored = await client.assistantConversation(conversationId);
    assert.deepEqual([stored.title, stored.revision], ['Original consent', 2]);
  } finally { server.close(); }
});

it('refuses a queued selection when its displayed row changes behind another selection', async () => {
  const server = assistantHistoryServer(), { client, writes } = server;
  const saved = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    const history = await createAssistantHistory({
      ...client,
      async assistantHistoryWrite(operation) {
        const result = await client.assistantHistoryWrite(operation);
        if (operation.operation === 'select') {
          saved.resolve();
          await release.promise;
        }
        return result;
      },
    }, sessionStorage, server.profileId, new AbortController().signal);
    const id = history.chats.selectedId?.(), other = await history.chats.create();
    assert.ok(id && typeof history.chats.select === 'function');
    const before = writes.length;
    const first = history.chats.select(other.id);
    await saved.promise;
    const queued = history.chats.select(id);
    assert.deepEqual(server.repository.apply({ operation: 'rename', conversationId: id, expectedRevision: 1, title: 'Other window' }, server.now()),
      { state: 'saved', conversationId: id, revision: 2 });
    release.resolve();
    await first;
    await assert.rejects(queued, /HUB_CHAT_UNAVAILABLE/u);
    assert.deepEqual(writes.slice(before), [{ operation: 'select', conversationId: other.id, expectedRevision: 1 }]);
    assert.equal(history.chats.read().find(chat => chat.id === id)?.title, 'Other window');
    await history.chats.select(id);
    assert.deepEqual(writes.slice(before + 1), [{ operation: 'select', conversationId: id, expectedRevision: 2 }]);
    const stored = await client.assistantConversation(id);
    assert.deepEqual([stored.title, stored.revision], ['Other window', 3]);
  } finally {
    release.resolve();
    server.close();
  }
});
