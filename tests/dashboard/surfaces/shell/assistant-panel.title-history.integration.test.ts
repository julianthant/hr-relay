// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { afterEach, it } from 'vitest';
import { ASSISTANT_UNKNOWN_NOTICE } from '../../../../src/dashboard/surfaces/assistant/assistant-model.js';
import { createAssistantController } from "../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js";
import { historyFor } from "../../../../src/dashboard/surfaces/assistant/assistant-controller-state.js";
import { createAssistantHistory } from "../../../../src/dashboard/surfaces/assistant/assistant-history-model.js";
import { assistantHistoryServer } from "../../../support/helpers/dashboard/assistant-history-server.js";
import type { AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, type AssistantHistoryOperation, type AssistantM1ConversationWire } from '../../../../src/models/dashboard/assistant.js';
import { createRunJourneyWorld } from '../../../support/helpers/dashboard/run-journey-world.js';
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);
const prompt = 'include them anyway' + '!'.repeat(45);
const answer = 'Ask for the rows again before including duplicates.';
const title = prompt.slice(0, 55);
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

it('names a visible queued answer before list catch-up after a same-session snapshot refresh', async () => checkCapturedAnswer());
it.each(['New chat', 'Manual title'])('rejects a captured answer after the list reports a manual save of %s', async manual => {
  await checkCapturedAnswer(manual);
});
async function checkCapturedAnswer(manual?: string) {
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
    const writes: Promise<void>[] = [];
    const { showTitle } = controller;
    assert.ok(showTitle);
    const reveal = () => showTitle(session, (name, revision) => writes.push(history.chats.rename(id, name, revision)));
    if (manual === undefined) {
      assert.equal(history.revision(id), 1);
      controller.bind({ authority: 2, session });
      const hide = reveal();
      queue.release();
      assert.equal((await held)?.revision, 3);
      await Promise.all(writes);
      const rename = { operation: 'rename', conversationId: id, expectedRevision: 3, title };
      assert.deepEqual(server.writes.slice(1), [rename]);
      assert.equal((await refresh())?.revision, 4);
      hide();
      controller.retire();
      const reopened = await createAssistantHistory(client, sessionStorage, server.profileId, new AbortController().signal);
      assert.deepEqual(reopened.chats.read().map(row => [row.id, row.title, row.revision]), [[id, title, 4]]);
      assert.equal(reopened.chats.selectedId?.(), id);
      assert.deepEqual(reopened.read(id)?.messages.map(row => row.text), [prompt, answer]);
      assert.deepEqual(queue.sent, [answerView.messages[0].id]);
      assert.deepEqual(server.writes.slice(1), [rename]);
      return;
    }
    const stale = await client.assistantHistory();
    const saved = server.repository.apply({ operation: 'rename', conversationId: id, expectedRevision: 3, title: manual }, server.now());
    assert.deepEqual(saved, { state: 'saved', conversationId: id, revision: 4 });
    await history.poll();
    assert.equal(history.revision(id), 1);
    assert.equal(history.chats.read()[0].title, manual);
    queue.release();
    assert.equal(await held, undefined);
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
}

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
      assert.ok(typeof history.chats.select === 'function');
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

it.each(['select', 'rename other'])('keeps a cleared answer out of History selection and automatic naming during %s', async path => {
  const queue = queuedChat('held'), { server, client } = queue;
  const session = {}, { signal } = new AbortController();
  try {
    const history = await createAssistantHistory(client, sessionStorage, server.profileId, signal);
    const id = history.chats.selectedId?.();
    assert.ok(id);
    const controller = createAssistantController(client, { authority: 1, session }, historyFor(history, id));
    await controller.refreshQueue(signal);
    await controller.enqueue(prompt, 'ask', []);
    queue.settle(id);
    const answered = await controller.refreshQueue(signal);
    assert.ok(answered && answered.revision === 3);
    const other = (await history.chats.create()).id;
    const members = history.chats.read().map(chat => chat.id);
    assert.deepEqual(members, [other, id]);
    const selecting = path === 'select';
    const before = server.writes.length;
    queue.holdNext();
    client.assistantHistory = async () => {
      const captured = await queue.captured;
      assert.equal(captured.id, selecting ? id : other);
      assert.equal(captured.revision, selecting ? 4 : 2);
      const cleared = server.repository.apply({ operation: 'clear', conversationId: id, expectedRevision: selecting ? 4 : 3 }, server.now());
      assert.deepEqual(cleared, { state: 'cleared', conversationId: id, transmissionMayHaveStarted: false });
      queue.release();
      return server.client.assistantHistory();
    };
    assert.ok(typeof history.chats.select === 'function');
    const result = selecting ? history.chats.select(id) : history.chats.rename(other, 'Other row');
    const [outcome] = await Promise.allSettled([result]);
    client.assistantHistory = server.client.assistantHistory;
    const attempts: AssistantHistoryOperation[] = [], writes: Promise<void>[] = [];
    const { showTitle } = controller;
    assert.ok(showTitle);
    const reveal = () => showTitle(session, (name, expectedRevision) => {
      attempts.push({ operation: 'rename', conversationId: id, expectedRevision, title: name });
      writes.push(history.chats.rename(id, name, expectedRevision));
    });
    const hide = reveal();
    hide();
    await Promise.allSettled(writes);
    assert.deepEqual(attempts, []);
    assert.equal(outcome.status, selecting ? 'rejected' : 'fulfilled');
    if (selecting) await assert.rejects(result, /HUB_CHAT_UNAVAILABLE/u);
    assert.equal(history.chats.selectedId?.(), other);
    assert.deepEqual(history.chats.read().map(chat => chat.id), members);
    assert.equal(history.title(id), undefined);
    const cached = history.chats.read().find(chat => chat.id === id);
    assert.ok(cached?.revision);
    await assert.rejects(history.chats.select(id), /HUB_CHAT_UNAVAILABLE/u);
    await assert.rejects(history.chats.rename(id, 'Manual name', cached.revision), /This chat changed elsewhere/u);
    await assert.rejects(history.chats.remove(id, cached.revision), /This chat changed elsewhere/u);
    if (selecting) assert.ok(history.title(other));
    const retained = await server.client.assistantConversation(other);
    assert.deepEqual([retained.title, retained.revision], selecting ? ['New chat', 1] : ['Other row', 2]);
    assert.equal(server.repository.conversation(id, server.now()), undefined);
    await history.poll();
    assert.deepEqual(history.chats.read().map(chat => chat.id), [other]);
    reveal();
    await Promise.allSettled(writes);
    assert.deepEqual(attempts, []);
    const reopened = await createAssistantHistory(client, sessionStorage, server.profileId, new AbortController().signal);
    assert.equal(reopened.chats.selectedId?.(), other);
    assert.deepEqual(reopened.chats.read().map(chat => [chat.id, chat.title]), [[other, retained.title]]);
    assert.equal(server.repository.conversation(id, server.now()), undefined);
    assert.deepEqual(server.writes.slice(before), selecting
      ? [{ operation: 'select', conversationId: id, expectedRevision: 3 }]
      : [{ operation: 'rename', conversationId: other, expectedRevision: 1, title: 'Other row' }]);
    controller.retire();
  } finally {
    queue.release();
    server.close();
  }
});
