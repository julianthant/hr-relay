// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import { ASSISTANT_UNKNOWN_NOTICE } from '../../../../src/dashboard/surfaces/assistant/assistant-model.js';
import { createAssistantController } from "../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js";
import { historyFor } from "../../../../src/dashboard/surfaces/assistant/assistant-controller-state.js";
import { createAssistantHistory } from "../../../../src/dashboard/surfaces/assistant/assistant-history-model.js";
import { assistantHistoryServer } from "../../../support/helpers/dashboard/assistant-history-server.js";
import type { AssistantQueries, DashboardClient } from '../../../../src/dashboard/client/index.js';
import { ToastProvider, TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { DashboardClientProvider } from '../../../../src/dashboard/state/client-context.js';
import { ChatGptAccountContext } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { assistantOpen } from '../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js';
import { HubShell } from '../../../../src/dashboard/surfaces/shell/hub-shell.js';
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, ASSISTANT_MODEL_COMMAND, type AssistantHistoryOperation, type AssistantM1ConversationWire, type AssistantM1Request } from '../../../../src/models/dashboard/assistant.js';
import { assistantAccountPort } from '../../../support/fixtures/dashboard/assistant-story-fixtures.js';
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from '../../../support/fixtures/dashboard/fixture-chatgpt-account.js';
import { createRunJourneyWorld } from '../../../support/helpers/dashboard/run-journey-world.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);
const prompt = 'include them anyway' + '!'.repeat(45);
const answer = 'Ask for the rows again before including duplicates.';
const title = prompt.slice(0, 55);
async function openShell(mode: string, holdSelection = false) {
  const saved = Promise.withResolvers<void>(), response = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>(), readback = Promise.withResolvers<void>();
  const relay = await world.open(), { client } = relay;
  await client.readProfileSession();
  const { assistantHistoryWrite: write, assistantConversation: read, assistantChangeTurn: change } = client;
  assert.ok(write && read && change && client.assistantHistory);
  const requests: AssistantM1Request[] = [], renames: AssistantHistoryOperation[] = [];
  const release = Promise.withResolvers<void>(), received = Promise.withResolvers<void>();
  let selecting = false;
  const queries: DashboardClient = {
    ...client,
    async assistantHistory(signal) {
      if (selecting) {
        reading.resolve();
        await readback.promise;
        if (mode === 'read failure') throw Error('Selection read failed');
      }
      return client.assistantHistory!(signal);
    },
    async assistantHistoryWrite(operation, signal) {
      if (operation.operation === 'select' && holdSelection) {
        const result = await write(operation, signal);
        saved.resolve();
        await response.promise;
        selecting = true;
        return result;
      }
      if (operation.operation === 'rename') {
        renames.push(operation);
        if (mode === 'stale' && renames.length === 1) {
          const result = await write({ ...operation, title: 'Other window' });
          assert.equal(result.state, 'saved');
        }
      }
      return write(operation, signal);
    },
    async assistantConversation(id, signal) {
      if ((mode === 'lost' || mode === 'refresh' || mode === 'replacement') && requests.length) await release.promise;
      return read(id, signal);
    },
    async assistantRespond(request) {
      requests.push(request);
      const result = await client.assistantRespond(request);
      received.resolve();
      await release.promise;
      if (mode === 'lost') throw Error('Lost reply');
      return result;
    },
    async assistantChangeTurn(operation, signal) {
      assert.ok(operation.operation === 'enqueue');
      requests.push(operation.request);
      const result = await change(operation, signal);
      if (result.state === 'refused') received.reject(Error(result.code));
      else received.resolve();
      await release.promise;
      return result;
    },
  };
  if (mode !== 'queue') delete queries.assistantChangeTurn;
  const connected = FIXTURE_CHATGPT_OCR_AVAILABLE.account;
  assert.ok(connected.state === 'connected');
  const account = assistantAccountPort(connected), snapshot = vi.spyOn(account, 'getSnapshot');
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  const panel = () => host.querySelector<HTMLElement>('#hub-panel-assistant');
  const header = () => panel()?.querySelector('.hub-chat-title')?.textContent;
  const waitTitle = (text: string) => relay.waitFor(() => header() === text ? text : undefined, text);
  const press = (name: RegExp) => relay.press(panel, name);
  async function mount(key: string) {
    const children = createElement(ChatGptAccountContext.Provider, { value: account },
      createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(HubShell, { settingsOpen: false }))));
    await act(async () => root.render(createElement(DashboardClientProvider, { key, client: queries, children })));
    await act(async () => assistantOpen.set(true));
    await waitTitle('New chat');
  }
  async function edit(text: string) {
    const field = panel()?.querySelector('textarea');
    assert.ok(field);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  async function send(text: string) {
    await edit(text);
    await press(/^Send message$/u);
  }
  async function startPrompt() {
    await mount('initial');
    await send(prompt);
    await received.promise;
  }
  async function close() {
    response.resolve();
    readback.resolve();
    release.resolve();
    await act(async () => root.unmount());
    assistantOpen.set(false);
    snapshot.mockRestore();
    host.remove();
  }
  const settle = () => act(async () => { release.resolve(); });
  const waitAnswer = () => relay.waitFor(() => panel()?.textContent?.includes(answer) ? true : undefined, 'the linked reply');
  const refresh = (replace: boolean) => {
    snapshot.mockReturnValue({ ...connected, email: replace ? 'another@example.test' : connected.email });
    return mount('initial');
  };
  return { relay, mount, close, send, startPrompt, edit, press, header, waitTitle, waitAnswer, settle, read, write, refresh,
    saved, response, reading, readback, panel, host, requests, renames, received: received.promise, list: client.assistantHistory };
}
it.each(['direct', 'lost', 'queue', 'stale', 'refresh', 'replacement'])('names only the first answered request after setup with %s', async mode => {
  const screen = await openShell(mode);
  const { relay, requests, renames, panel } = screen;
  try {
    await screen.mount('initial');
    await screen.send(ASSISTANT_MODEL_COMMAND);
    await relay.waitFor(() => panel()?.textContent?.includes('Assistant model:') ? true : undefined, 'setup reply');
    assert.deepEqual(renames, []);
    if (mode === 'queue') {
      await relay.press(() => panel()?.querySelector('.hub-header-actions') ?? null, /^New chat$/u);
      await relay.waitFor(() => panel()?.textContent?.includes('How can I help?') ? true : undefined, 'fresh chat after setup');
    }
    await screen.send(prompt);
    await screen.received;
    const [{ conversationId, messageId }] = requests;
    await screen.edit('Keep my next draft');
    if (mode === 'queue') await screen.press(/^History$/u);
    if (mode === 'replacement' || mode === 'refresh') await screen.refresh(mode === 'replacement');
    assert.deepEqual(renames, []);
    await screen.settle();
    if (mode === 'replacement') {
      await screen.mount('reopened');
      await screen.waitAnswer();
      assert.deepEqual(renames, []);
    } else {
      await screen.waitAnswer();
      if (mode === 'queue') {
        assert.deepEqual(renames, []);
        await relay.press(() => screen.host.querySelector('.hub-slot-header'), /^History$/u);
      }
      const expected = mode === 'stale' ? 'Other window' : title;
      await screen.waitTitle(expected);
      assert.equal(panel()?.querySelector('textarea')?.value, 'Keep my next draft');
      await screen.press(/^History$/u);
      assert.equal(screen.host.querySelector('.hub-chat-open strong')?.textContent, expected);
      assert.deepEqual(renames, [{ operation: 'rename', conversationId, expectedRevision: mode === 'queue' ? 3 : 4, title }]);
      assert.equal((await screen.read(conversationId)).title, expected);
    }
    assert.equal(requests.length, 1);
    const saved = await screen.read(conversationId);
    assert.deepEqual(saved.messages.filter(row => row.kind === 'turn').map(row => [row.id, row.delivery]), [[messageId, 'answered']]);
    assert.deepEqual([relay.stored.writeIntents(), relay.stored.writeAttempts()], [0, []]);
  } finally { await screen.close(); }
});
it.each(['header', 'history'])('preserves an identical manual title from the %s before a delayed answer and after reopening and sending again', async source => {
  const screen = await openShell('manual');
  const { relay, requests, renames } = screen;
  try {
    await screen.startPrompt();
    const [{ conversationId }] = requests;
    if (source === 'history') {
      await screen.press(/^History$/u);
      await relay.press(() => screen.host.querySelector('.hub-history'), /^Rename chat New chat$/u);
    } else {
      const header = screen.panel()?.querySelector<HTMLButtonElement>('.hub-chat-title');
      assert.ok(header);
      await act(async () => header.click());
    }
    await screen.settle();
    await screen.waitAnswer();
    assert.deepEqual(renames, []);
    await relay.press(() => document, /^Save$/u);
    await relay.waitFor(() => screen.host.textContent?.includes('Chat renamed.') ? true : undefined, 'rename confirmation');
    await screen.mount('reopened');
    await screen.waitAnswer();
    await screen.send('include them anyway');
    await relay.waitFor(() => requests[1], 'second send');
    await relay.waitFor(() => screen.panel()?.querySelector('textarea')?.value === '' ? true : undefined, 'second receipt');
    assert.equal(screen.header(), 'New chat');
    assert.deepEqual(renames, [{ operation: 'rename', conversationId, expectedRevision: 3, title: 'New chat' }]);
    const reopened = await screen.read(conversationId);
    assert.equal(reopened.title, 'New chat');
    assert.deepEqual(reopened.messages.filter(row => row.kind === 'turn').map(row => row.id), requests.map(request => request.messageId));
    assert.equal(requests.length, 2);
  } finally { await screen.close(); }
});
it.each(['eligible', 'back', 'manual', 'read failure'])('waits for current History row selection and readback when %s', async mode => {
  const screen = await openShell(mode, true);
  const { host, relay, renames, saved, response, reading, readback } = screen;
  try {
    await screen.startPrompt();
    await screen.press(/^History$/u);
    await screen.settle();
    await screen.waitAnswer();
    const [{ conversationId }] = screen.requests;
    const row = host.querySelector<HTMLButtonElement>('.hub-chat-open[aria-current="true"]');
    assert.ok(row);
    assert.deepEqual(renames, []);
    await act(async () => row.click());
    await saved.promise;
    assert.deepEqual(renames, []);
    assert.ok(row.isConnected);
    assert.equal((await screen.read(conversationId)).revision, 4);
    if (mode === 'manual') assert.deepEqual(await screen.write({ operation: 'rename', conversationId, expectedRevision: 4, title: 'New chat' }),
      { state: 'saved', conversationId, revision: 5 });
    if (mode === 'back') await relay.press(() => host.querySelector('.hub-slot-header'), /^History$/u);
    response.resolve();
    await reading.promise;
    assert.deepEqual(renames, []);
    assert.equal(row.isConnected, mode !== 'back');
    readback.resolve();
    const eligible = mode === 'eligible' || mode === 'back';
    if (mode === 'read failure') {
      await relay.waitFor(() => host.querySelector('.hub-history')?.textContent?.includes('Selection read failed') || undefined, 'selection failure');
      assert.ok(row.isConnected);
    } else {
      await relay.waitFor(() => !row.isConnected || undefined, 'selected chat');
      await screen.waitTitle(eligible ? title : 'New chat');
    }
    assert.deepEqual(renames, eligible ? [{ operation: 'rename', conversationId, expectedRevision: 4, title }] : []);
    const stored = await screen.read(conversationId);
    assert.equal(stored.revision, mode === 'read failure' ? 4 : 5);
    assert.equal(stored.title, eligible ? title : 'New chat');
  } finally { await screen.close(); }
});
it('keeps a delayed answer with its original chat through a switch and reselect', async () => {
  const screen = await openShell('switch');
  const { relay, requests, renames } = screen;
  try {
    await screen.startPrompt();
    const [{ conversationId }] = requests;
    await screen.press(/^History$/u);
    await relay.press(() => screen.host.querySelector('.hub-slot-header'), /^New chat$/u);
    await relay.waitFor(() => screen.host.querySelector('.hub-chat-title') !== null && !screen.panel()?.querySelector('.hub-message.operator') ? true : undefined, 'new empty chat');
    await screen.edit('Another draft');
    await screen.settle();
    assert.deepEqual(renames, []);
    await screen.press(/^History$/u);
    const previous = screen.host.querySelector<HTMLButtonElement>('.hub-chat-row[data-current="false"] .hub-chat-open');
    assert.ok(previous);
    await act(async () => previous.click());
    await screen.waitTitle(title);
    assert.deepEqual(renames, [{ operation: 'rename', conversationId, expectedRevision: 4, title }]);
    const other = (await screen.list()).chats.find(row => row.id !== conversationId);
    assert.ok(other);
    assert.equal((await screen.read(other.id)).composer, 'Another draft');
    assert.equal(requests.length, 1);
  } finally { await screen.close(); }
});
it('leaves a failed reply unnamed even after another turn answers', async () => {
  const screen = await openShell('failed');
  try {
    await screen.mount('initial');
    await screen.send('Read this note');
    await screen.received;
    await screen.settle();
    const [{ conversationId, messageId }] = screen.requests;
    await screen.relay.waitFor(() => screen.panel()?.querySelector('[role=alert]'), 'the refusal');
    const failed = await screen.read(conversationId);
    assert.deepEqual(failed.messages.map(row => [row.id, row.delivery]), [[messageId, 'refused']]);
    await screen.send(prompt);
    await screen.waitAnswer();
    assert.equal(screen.header(), 'New chat');
    assert.deepEqual(screen.renames, []);
    assert.equal(screen.requests.length, 2);
  } finally { await screen.close(); }
});
it('discards a hidden candidate when another window saves the same title before readback', async () => {
  const screen = await openShell('lost');
  try {
    await screen.startPrompt();
    const [{ conversationId }] = screen.requests;
    await screen.press(/^History$/u);
    const changed = await screen.write({ operation: 'rename', conversationId, expectedRevision: 3, title: 'New chat' });
    assert.deepEqual(changed, { state: 'saved', conversationId, revision: 4 });
    await screen.settle();
    await screen.waitAnswer();
    assert.deepEqual(screen.renames, []);
    await screen.relay.press(() => screen.host.querySelector('.hub-slot-header'), /^History$/u);
    assert.equal(screen.header(), 'New chat');
    assert.deepEqual(screen.renames, []);
    assert.equal((await screen.read(conversationId)).revision, 4);
    assert.equal(screen.requests.length, 1);
  } finally { await screen.close(); }
});
it('publishes creation authority to the first listener after a held pre-create poll', async () => {
  const server = assistantHistoryServer();
  const held = Promise.withResolvers<void>(), captured = Promise.withResolvers<void>(), created = Promise.withResolvers<void>();
  let polling = false;
  try {
    const history = await createAssistantHistory({
      ...server.client,
      async assistantHistory() {
        const list = await server.client.assistantHistory();
        if (polling) {
          captured.resolve();
          await held.promise;
        }
        return list;
      },
      async assistantHistoryWrite(operation) {
        const result = await server.client.assistantHistoryWrite(operation);
        if (polling && operation.operation === 'create') created.resolve();
        return result;
      },
    }, sessionStorage, server.profileId, new AbortController().signal);
    const first = history.chats.selectedId?.();
    const published: boolean[] = [];
    history.subscribe(() => {
      const id = history.chats.selectedId?.();
      if (id && id !== first) published.push(Boolean(history.title(id)));
    });
    polling = true;
    const poll = history.poll();
    await captured.promise;
    const creating = history.chats.create();
    await created.promise;
    held.resolve();
    await poll;
    const chat = await creating;
    assert.deepEqual(published, [true]);
    assert.ok(history.title(chat.id));
  } finally {
    held.resolve();
    server.close();
  }
});
function queuedChat(mode: string) {
  const server = assistantHistoryServer();
  const { repository, now } = server;
  const sent: string[] = [];
  const release = Promise.withResolvers<void>(), captured = Promise.withResolvers<AssistantM1ConversationWire>();
  let hold = false;
  const client = {
    ...server.client,
    async assistantConversation(id: string) {
      const view = { ...await server.client.assistantConversation(id), turnQueue: repository.queueView(id, now()) };
      if (hold) {
        hold = false;
        captured.resolve(view);
        await release.promise;
      }
      return view;
    },
    async assistantRespond(): Promise<never> { throw Error('Unexpected direct send'); },
    async assistantChangeTurn(operation) {
      if (operation.operation === 'enqueue') {
        sent.push(operation.request.messageId);
        if (sent.length === 1 && mode === 'unreceived') throw Error('Request lost');
        if (sent.length === 1 && mode === 'rejected') return { state: 'refused', code: 'ASSISTANT_CONVERSATION_BUSY' };
      }
      assert.ok(operation.operation === 'enqueue' || operation.operation === 'edit');
      repository.changeQueue(operation, now(), { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT });
      if (operation.operation === 'enqueue' && sent.length === 1 && mode === 'ambiguous') {
        const { conversationId, messageId } = operation.request;
        repository.changeQueue({ operation: 'remove', conversationId, messageId, expectedQueueRevision: operation.expectedQueueRevision + 1 }, now());
        throw Error('Response lost after removal');
      }
      return { state: 'updated' };
    },
  } satisfies AssistantQueries;
  function settle(id: string, refused = false) {
    const head = repository.queueHead(id, now());
    assert.ok(head);
    const { message: text, messageId, expectedRevision } = head.request;
    const accepted = repository.accept({ conversationId: id, messageId, expectedRevision, text, modelText: text,
      subjectRef: null, attachments: [], proposalAnswer: null, now: now(), queued: true });
    assert.ok(accepted.state === 'accepted');
    const usage = { state: 'measured' as const, callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    assert.ok(repository.settle(accepted, refused ? { delivery: 'refused', code: 'ASSISTANT_UNAVAILABLE', usage } : {
      delivery: 'answered', usage, reply: { id: crypto.randomUUID(), kind: 'answer', modelText: answer,
        parts: [{ kind: 'text', runs: [{ kind: 'plain', text: answer }] }] },
    }, now()));
  }
  return { server, client, sent, settle, holdNext() { hold = true; }, captured: captured.promise, release: release.resolve };
}

it.each(['reverse', 'edit', 'unreceived', 'rejected', 'ambiguous', 'refused'])('binds the title to the first verified queued prompt through %s', async mode => {
  const queue = queuedChat(mode);
  const { server, client, sent } = queue;
  const session = {}, { signal } = new AbortController();
  try {
    const history = await createAssistantHistory(client, sessionStorage, server.profileId, signal);
    const id = history.chats.selectedId?.();
    assert.ok(id);
    const controller = createAssistantController(client, { authority: 1, session }, historyFor(history, id));
    const refresh = () => controller.refreshQueue(signal);
    const send = (text: string) => controller.enqueue(text, 'ask', []);
    await refresh();
    if (['unreceived', 'rejected', 'ambiguous'].includes(mode)) {
      await assert.rejects(send(prompt), mode === 'rejected' ? { code: 'ASSISTANT_CONVERSATION_BUSY' } : { message: ASSISTANT_UNKNOWN_NOTICE });
      assert.deepEqual(server.repository.queueView(id, server.now())?.items, []);
    } else if (mode === 'edit') {
      await send('Discard this text');
      const view = controller.snapshot().turnQueue;
      assert.ok(view);
      await controller.editQueued(sent[0], prompt, view.revision);
    } else {
      await send(prompt);
      queue.settle(id, mode === 'refused');
      await refresh();
    }
    if (mode === 'reverse') {
      queue.holdNext();
      const old = refresh();
      await queue.captured;
      controller.bind({ authority: 2, session });
      await send('Second prompt');
      queue.settle(id);
      assert.equal((await refresh())?.revision, 5);
      queue.release();
      await old;
    } else {
      if (mode !== 'edit') await send(prompt);
      queue.settle(id);
      await refresh();
    }
    assert.equal(sent.length, mode === 'edit' ? 1 : 2);
    assert.equal(new Set(sent).size, sent.length);
    const writes: Promise<void>[] = [];
    const { showTitle } = controller;
    assert.ok(showTitle);
    const reveal = () => showTitle(session, (name, revision) => writes.push(history.chats.rename(id, name, revision)));
    assert.equal(server.writes.length, 1);
    const hide = reveal();
    hide();
    await Promise.all(writes);
    reveal();
    const veto = mode === 'refused' || mode === 'ambiguous';
    assert.deepEqual(server.writes.slice(1), veto ? [] : [{ operation: 'rename', conversationId: id, expectedRevision: mode === 'reverse' ? 5 : 3, title }]);
    assert.equal((await client.assistantConversation(id)).title, veto ? 'New chat' : title);
    controller.retire();
  } finally {
    queue.release();
    server.close();
  }
});

it.each(['New chat', 'Manual title'])('rejects a captured answer after the list reports a manual save of %s', async manual => {
  const queue = queuedChat('held'), { server, client } = queue;
  const session = {}, { signal } = new AbortController();
  try {
    const history = await createAssistantHistory(client, sessionStorage, server.profileId, signal);
    const id = history.chats.selectedId?.();
    assert.ok(id);
    const controller = createAssistantController(client, { authority: 1, session }, historyFor(history, id));
    const refresh = () => controller.refreshQueue(signal);
    await refresh();
    await controller.enqueue(prompt, 'ask', []);
    queue.settle(id);
    queue.holdNext();
    const held = refresh();
    const answerView = await queue.captured;
    assert.equal(answerView.revision, 3);
    const stale = await client.assistantHistory();
    const saved = server.repository.apply({ operation: 'rename', conversationId: id, expectedRevision: 3, title: manual }, server.now());
    assert.deepEqual(saved, { state: 'saved', conversationId: id, revision: 4 });
    await history.poll();
    assert.equal(history.revision(id), 1);
    assert.equal(history.chats.read()[0].title, manual);
    queue.release();
    assert.equal(await held, undefined);
    const writes: Promise<void>[] = [];
    const { showTitle } = controller;
    assert.ok(showTitle);
    const reveal = () => showTitle(session, (name, revision) => writes.push(history.chats.rename(id, name, revision)));
    const hide = reveal();
    hide();
    await Promise.all(writes);
    assert.equal(server.writes.length, 1);
    client.assistantHistory = async () => stale;
    await history.poll();
    assert.equal(history.chats.read()[0].title, manual);
    assert.equal(history.observe(answerView), false);
    assert.equal((await refresh())?.revision, 4);
    reveal();
    await Promise.all(writes);
    assert.deepEqual(writes, []);
    assert.equal(server.writes.length, 1);
    const stored = await server.client.assistantConversation(id);
    assert.equal(stored.revision, 4);
    assert.equal(stored.title, manual);
    controller.retire();
  } finally {
    queue.release();
    server.close();
  }
});

async function revealAfterRefresh(switching: boolean, manual: string | undefined) {
  const queue = queuedChat('held'), { server, client } = queue;
  const session = {}, { signal } = new AbortController();
  try {
    const history = await createAssistantHistory(client, sessionStorage, server.profileId, signal);
    const first = history.chats.selectedId?.();
    assert.ok(first);
    const id = switching ? first : (await history.chats.create()).id;
    const controller = createAssistantController(client, { authority: 1, session }, historyFor(history, id));
    await controller.refreshQueue(signal);
    await controller.enqueue(prompt, 'ask', []);
    queue.settle(id);
    assert.equal((await controller.refreshQueue(signal))?.revision, 3);
    const other = switching ? (await history.chats.create()).id : first;
    const members = history.chats.read().map(chat => chat.id);
    const revision = switching ? 4 : 3;
    function saveElsewhere() {
      if (manual === undefined) return;
      const conversationId = crypto.randomUUID();
      const created = server.repository.apply({ operation: 'create', conversationId, title: 'Remote chat' }, server.now());
      assert.deepEqual(created, { state: 'saved', conversationId, revision: 1 });
      const saved = server.repository.apply({ operation: 'rename', conversationId: id, expectedRevision: revision, title: manual }, server.now());
      assert.deepEqual(saved, { state: 'saved', conversationId: id, revision: revision + 1 });
    }
    if (switching) {
      queue.holdNext();
      client.assistantHistory = async () => {
        const captured = await queue.captured;
        assert.equal(captured.id, id);
        assert.equal(captured.revision, 4);
        saveElsewhere();
        queue.release();
        return server.client.assistantHistory();
      };
      assert.ok(history.chats.select);
      await history.chats.select(id);
      client.assistantHistory = server.client.assistantHistory;
    } else {
      saveElsewhere();
      await history.chats.rename(other, 'Other row');
    }
    assert.equal(history.chats.selectedId?.(), id);
    assert.deepEqual(history.chats.read().map(chat => chat.id), members);
    assert.equal(history.chats.read().find(chat => chat.id === id)?.title, manual ?? 'New chat');
    const before = server.writes.length;
    const attempts: AssistantHistoryOperation[] = [];
    const writes: Promise<void>[] = [];
    const { showTitle } = controller;
    assert.ok(showTitle);
    const reveal = () => showTitle(session, (name, expectedRevision) => {
      attempts.push({ operation: 'rename', conversationId: id, expectedRevision, title: name });
      writes.push(history.chats.rename(id, name, expectedRevision));
    });
    const expected = manual === undefined ? [{ operation: 'rename', conversationId: id, expectedRevision: revision, title }] : [];
    const hide = reveal();
    hide();
    await Promise.allSettled(writes);
    assert.deepEqual(attempts, expected);
    assert.deepEqual(server.writes.slice(before), expected);
    await Promise.all(writes);
    assert.equal((await controller.refreshQueue(signal))?.revision, revision + 1);
    reveal();
    await Promise.all(writes);
    assert.deepEqual(attempts, expected);
    assert.deepEqual(server.writes.slice(before), expected);
    const stored = await server.client.assistantConversation(id);
    assert.equal(stored.revision, revision + 1);
    assert.equal(stored.title, manual ?? title);
    assert.equal(history.chats.read().find(chat => chat.id === id)?.title, stored.title);
    controller.retire();
  } finally {
    queue.release();
    server.close();
  }
}

it.each(['New chat', 'Manual title', undefined])('checks the held answer against the list after renaming another row with external title %s', async manual => {
  await revealAfterRefresh(false, manual);
});

it.each(['New chat', 'Manual title', undefined])('checks the held answer against the list after reselect captures revision four with external title %s', async manual => {
  await revealAfterRefresh(true, manual);
});
