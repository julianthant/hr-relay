// @vitest-environment jsdom
import { assistantConnectedAccount } from '../../../support/fixtures/dashboard/assistant-connected-account.js';
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { useAssistantPanel, type AssistantFile, type AssistantPorts } from '../../../../src/dashboard/surfaces/shell/assistant-panel-model.js';
import { useComposer } from '../../../../src/dashboard/surfaces/shell/composer-model.js';
import assert from 'node:assert/strict';
import { ChatGptAccountContext } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { it, vi } from 'vitest';
import { isTypedYes } from '../../../../src/backend/assistant/typed-proposals.js';
import { AssistantHistoryRefusal } from '../../../../src/backend/storage/sqlite/assistant-history.js';
import type { AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { createAssistantController, useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { historyFor } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-state.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { ASSISTANT_UNKNOWN_NOTICE } from '../../../../src/dashboard/surfaces/assistant/assistant-model.js';
import {
  ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, ASSISTANT_FAILURES, AssistantProposalSnapshotSchema, assistantProposalDigest, type AssistantTurnOperation,
} from '../../../../src/models/dashboard/assistant.js';
import { assistantM1HistoryFixture } from '../../../support/helpers/assistant-m1-history-fixture.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';

type HistoryStorage = ReturnType<typeof assistantM1HistoryFixture>;
type Enqueue = Extract<AssistantTurnOperation, { operation: 'enqueue' }>;

function storeProposal(storage: HistoryStorage, turn: Parameters<HistoryStorage['history']['accept']>[0], label: string): string {
  const { conversationId, now } = turn;
  const accepted = storage.history.accept(turn);
  assert.ok(accepted.state === 'accepted');
  const renderedMessageId = crypto.randomUUID();
  assert.ok(storage.history.settle(accepted, {
    delivery: 'answered', usage: { state: 'measured', callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    reply: { id: renderedMessageId, kind: 'answer', parts: [{ kind: 'text', runs: [{ kind: 'plain', text: label }] }], modelText: label },
  }, now));
  const draft = {
    id: crypto.randomUUID(), profileId: storage.profileId(), conversationId, renderedMessageId, revision: 1, sourceMessageId: turn.messageId,
    label, dryRun: true, createdAt: now, options: { browserMode: 'headless', captureBrowserScreenshots: true, priority: 'interactive' } as const,
    rows: [{ id: crypto.randomUUID(), ordinal: 1, title: 'Synthetic row', display: { kind: 'request' } as const,
      operation: { kind: 'workflow-start', workflowId: 'person-lookup', submission: {}, reviewed: 'a'.repeat(64) } as const }],
  };
  storage.proposals().issue(AssistantProposalSnapshotSchema.parse({ ...draft, renderedDigest: assistantProposalDigest(draft) }));
  return draft.id;
}

function answerClient(server: ReturnType<typeof assistantHistoryServer>, sent: Enqueue[], failReads = () => false) {
  return {
    ...server.client,
    async assistantConversation(id: string) {
      if (failReads()) throw new TypeError('readback unavailable');
      return { ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantChangeTurn(operation) {
      assert.ok(operation.operation === 'enqueue');
      sent.push(operation);
      try {
        server.repository.changeQueue(operation, server.now(), { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT }, isTypedYes(operation.request.message));
      } catch (error) {
        assert.ok(error instanceof AssistantHistoryRefusal);
        return { state: 'refused', code: error.code };
      }
      if (failReads()) throw new TypeError('lost mutation response');
      return { state: 'updated' };
    },
    async assistantRespond() { throw new Error('unexpected direct send'); },
  } satisfies AssistantQueries;
}

it('refuses a yes sent before a new proposal was shown and binds it only on the next press', async () => {
  const server = assistantHistoryServer();
  const { repository } = server;
  const sent: Enqueue[] = [];
  let failReads = false;
  const client = answerClient(server, sent, () => failReads);
  const history = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const id = history.chats.selectedId?.();
  assert.ok(id);
  const now = server.now();
  const storage = assistantM1HistoryFixture({ now, acceptedAt: now, profileId: server.profileId }, server.database);
  const openProposal = () => storage.proposals().open(id)?.snapshot.id;
  const controller = createAssistantController(client, { authority: 'selected' }, historyFor(history, id));
  try {
    const firstProposal = storeProposal(storage, storage.input(id, 'Prepare a dry run'), 'Start one dry run');
    await controller.refreshQueue(new AbortController().signal);
    assert.equal(controller.snapshot().messages.at(-1)?.text, 'Start one dry run');
    assert.equal(openProposal(), firstProposal);

    const message = 'Also include the second person';
    failReads = true;
    await assert.rejects(() => controller.enqueue(message, 'ask', []), { message: ASSISTANT_UNKNOWN_NOTICE });
    const unknown = sent[0];
    assert.ok(unknown);
    const secondProposal = storeProposal(storage, { ...storage.input(id, message), messageId: unknown.request.messageId, queued: true }, 'Start two dry runs');
    failReads = false;
    assert.equal(controller.snapshot().messages.at(-1)?.text, 'Start one dry run');

    controller.action({ type: 'edit', value: 'yes' });
    await assert.rejects(() => controller.enqueue('yes', 'ask', []), { message: ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_BUSY });
    assert.equal(controller.snapshot().draft, 'yes');
    assert.equal(controller.snapshot().messages.at(-1)?.text, 'Start two dry runs');
    assert.deepEqual(repository.queueView(id, now)?.items, []);
    assert.equal(openProposal(), secondProposal);
    assert.equal(sent.length, 2);
    assert.ok(sent[1] && sent[1].request.expectedRevision < storage.revision(id));

    await controller.enqueue('yes', 'ask', []);
    assert.equal(sent.length, 3);
    const head = repository.queueHead(id, now);
    assert.equal(head?.request.messageId, sent[2]?.request.messageId);
    assert.equal(head?.mayAnswer, true);
    assert.equal(openProposal(), secondProposal);
  } finally {
    controller.retire();
    server.close();
  }
});

it.each(['held spreadsheet save', 'history refresh before queue read'])('keeps a stored proposal open across screen changes and refuses yes after %s', async scenario => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  const server = assistantHistoryServer();
  const now = server.now();
  const storage = assistantM1HistoryFixture({ now, acceptedAt: now, profileId: server.profileId }, server.database);
  const client = answerClient(server, []);
  const history = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const id = history.chats.selectedId?.();
  assert.ok(id);
  const first = storeProposal(storage, storage.input(id), 'Start one dry run');
  await history.refresh(id);
  const gate = Promise.withResolvers<void>();
  const ports = { onRegisterSpreadsheet: () => gate.promise };
  const conversationPort = { initial: () => ({ id, title: 'Chat', files: [] }) };
  const file: AssistantFile = { id: 'book', name: 'Book.csv', status: 'Attached', stage: { state: 'spreadsheet' },
    workbook: { name: 'Book.csv', themes: {}, hasFormulas: false, sheets: [] } };
  const controller = createAssistantController(client, { authority: 'selected', view: 'queue' }, historyFor(history, id));
  let composer!: ReturnType<typeof useComposer>;
  const toast = vi.fn(() => 'toast');
  function Harness() {
    const served = useAssistantController(client, server.profileId, { readModels: false, shellMounted: false, toast });
    const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
    const panel = useAssistantPanel({ conversationPort, ports, served: { ...served, state, queue: controller } });
    composer = useComposer({ initialText: 'yes', onSend: panel.send });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: assistantConnectedAccount }, createElement(Harness))));
    if (scenario === 'held spreadsheet save') await act(async () => controller.refreshQueue(new AbortController().signal));
    assert.equal(controller.snapshot().messages.at(-1)?.text, 'Start one dry run');
    await act(async () => controller.bind({ authority: 'selected', view: 'run-logs' }));
    assert.equal(storage.proposals().open(id)?.snapshot.id, first);
    assert.equal(controller.snapshot().messages.at(-1)?.text, 'Start one dry run');
    await act(async () => composer.setFiles([file]));
    let sending!: Promise<void>;
    if (scenario === 'held spreadsheet save') await act(async () => { sending = composer.send(); });
    const second = storeProposal(storage, storage.input(id), 'Start two dry runs');
    if (scenario === 'held spreadsheet save') {
      await act(async () => { await controller.refreshQueue(new AbortController().signal); });
      assert.equal(controller.snapshot().messages.at(-1)?.text, 'Start two dry runs');
    } else {
      await history.refresh(id);
      assert.equal(controller.snapshot().messages.at(-1)?.text, 'Start one dry run');
      assert.equal(history.revision(id), storage.revision(id));
      await act(async () => { sending = composer.send(); });
    }
    await act(async () => {
      gate.resolve();
      await sending;
    });
    assert.deepEqual(toast.mock.calls, [[{ tone: 'warning', title: 'Message not sent' }]]);
    assert.equal(composer.text, 'yes');
    assert.deepEqual(composer.files, [file]);
    assert.equal(storage.proposals().open(id)?.snapshot.id, second);
    assert.deepEqual(server.repository.queueView(id, now)?.items, []);
  } finally {
    await act(async () => root.unmount());
    controller.retire();
    server.close();
  }
});


it('refuses a duplicate worksheet check after autosave when the original send landed', async () => {
  const server = assistantHistoryServer();
  const sent: Enqueue[] = [];
  let failReads = false;
  const client = answerClient(server, sent, () => failReads);
  const history = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const id = history.chats.selectedId?.();
  assert.ok(id);
  const controller = createAssistantController(client, { authority: 'selected' }, historyFor(history, id));
  try {
    await controller.refreshQueue(new AbortController().signal);
    const worksheet = { kind: 'sheet' as const, libraryId: 'roster', sheetId: 'sheet', version: 1, rowIds: ['row'] };
    const context = { revision: controller.displayedRevision(), spreadsheets: [], worksheet };
    const message = 'Check this sheet for Emergency Contact documents on file';
    failReads = true;
    await assert.rejects(() => controller.enqueue(message, 'ask', [], context), { message: ASSISTANT_UNKNOWN_NOTICE });
    failReads = false;
    const saved = { ...context, worksheet: { ...worksheet, version: 2 } };
    await assert.rejects(() => controller.enqueue(message, 'ask', [], saved), { code: 'ASSISTANT_EARLIER_MESSAGE_RECEIVED' });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].request.worksheet, worksheet);
  } finally {
    controller.retire();
    server.close();
  }
});

it('refuses the message sent after its files were read again when the earlier one arrived in the meantime', async () => {
  const server = assistantHistoryServer();
  const { repository } = server;
  const sent: Enqueue[] = [];
  const served = answerClient(server, sent);
  let attempt = 0;
  const client = { ...served, async assistantChangeTurn(operation) {
    attempt++;
    if (attempt === 2) return { state: 'refused', code: 'ASSISTANT_ATTACHMENT_UNAVAILABLE' } as const;
    if (attempt > 2) return served.assistantChangeTurn(operation);
    assert.ok(operation.operation === 'enqueue');
    sent.push(operation);
    throw new TypeError('lost request');
  } } satisfies AssistantQueries;
  const history = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const id = history.chats.selectedId?.();
  assert.ok(id);
  const controller = createAssistantController(client, { authority: 'selected' }, historyFor(history, id));
  const send = { revision: controller.displayedRevision(), spreadsheets: [], checked: {} };
  try {
    await assert.rejects(() => controller.enqueue('File this', 'ask', [], { ...send, attachmentsLeftOut: true }), { message: ASSISTANT_UNKNOWN_NOTICE });
    await assert.rejects(() => controller.enqueue('File this', 'ask', [], send), { code: 'ASSISTANT_ATTACHMENT_UNAVAILABLE' });
    assert.equal(sent.length, 1);
    const earlier = sent[0];
    assert.ok(earlier);
    repository.changeQueue(earlier, server.now(), { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT });
    await controller.refreshQueue(new AbortController().signal);
    assert.equal(controller.snapshot().turnQueue?.items.length, 1);
    await assert.rejects(() => controller.enqueue('File this', 'ask', [], send), { message: ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE });
    assert.equal(sent.length, 2);
    assert.deepEqual(repository.queueView(id, server.now())?.items.map(({ messageId }) => messageId), [earlier.request.messageId]);
  } finally {
    controller.retire();
    server.close();
  }
});

async function loseYes(ports: AssistantPorts = {}, files: readonly AssistantFile[] = []) {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  const server = assistantHistoryServer();
  const now = server.now();
  const storage = assistantM1HistoryFixture({ now, acceptedAt: now, profileId: server.profileId }, server.database);
  const sent: Enqueue[] = [];
  const reads = { failing: false };
  const client = answerClient(server, sent, () => reads.failing);
  const history = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const id = history.chats.selectedId?.();
  assert.ok(id);
  storeProposal(storage, storage.input(id), 'Start one dry run');
  const controller = createAssistantController(client, { authority: 'selected' }, historyFor(history, id));
  const conversationPort = { initial: () => ({ id, title: 'Chat', files: [] }) };
  const shown: { composer?: ReturnType<typeof useComposer>; error?: string | null } = {};
  function Harness() {
    const served = useAssistantController(client, server.profileId, { readModels: false, shellMounted: false });
    const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
    const panel = useAssistantPanel({ conversationPort, ports, served: { ...served, state, queue: controller } });
    shown.composer = useComposer({ initialText: 'yes', onSend: panel.send });
    shown.error = panel.error;
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: assistantConnectedAccount }, createElement(Harness))));
  const read = () => act(async () => { await controller.followQueue(new AbortController().signal); });
  const composer = () => shown.composer ?? assert.fail();
  await read();
  await act(async () => composer().setFiles(files));
  reads.failing = true;
  await act(async () => { await composer().send(); });
  assert.equal(shown.error, ASSISTANT_UNKNOWN_NOTICE);
  assert.equal(composer().text, 'yes');
  const lost = sent[0] ?? assert.fail();
  const next = storeProposal(storage, { ...storage.input(id, 'yes'), messageId: lost.request.messageId, queued: true }, 'Start two dry runs');
  reads.failing = false;
  const close = async () => {
    await act(async () => root.unmount());
    controller.retire();
    server.close();
  };
  return { server, storage, sent, lost, next, id, now, read, composer, error: () => shown.error, controller, close };
}

it('clears a yes whose reply was lost once the chat shows it, and takes a later yes as a new message', async () => {
  const { server, storage, sent, lost, next, id, now, read, composer, error, controller, close } = await loseYes();
  try {
    await read();
    assert.equal(controller.snapshot().messages.at(-1)?.text, 'Start two dry runs');
    assert.equal(composer().text, '');
    assert.equal(error(), null);
    assert.equal(sent.length, 1);
    await act(async () => composer().setText('yes'));
    await act(async () => { await composer().send(); });
    assert.equal(error(), null);
    assert.equal(composer().text, '');
    assert.equal(sent.length, 2);
    const later = sent[1] ?? assert.fail();
    assert.notEqual(later.request.messageId, lost.request.messageId);
    assert.equal(later.request.expectedRevision, storage.revision(id));
    const head = server.repository.queueHead(id, now);
    assert.equal(head?.request.messageId, later.request.messageId);
    assert.equal(head?.mayAnswer, true);
    assert.equal(storage.proposals().open(id)?.snapshot.id, next);
  } finally {
    await close();
  }
});

it('sends a message once when the chat shows it while a second Send still saves its spreadsheet', async () => {
  const saves = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let started = 0;
  saves[0]?.resolve();
  const onRegisterSpreadsheet = () => saves[started++]?.promise ?? assert.fail();
  const book: AssistantFile = { id: 'book', name: 'Book.csv', status: 'Attached', stage: { state: 'spreadsheet' },
    workbook: { name: 'Book.csv', themes: {}, hasFormulas: false, sheets: [] } };
  const { server, sent, id, now, read, composer, error, close } = await loseYes({ onRegisterSpreadsheet }, [book]);
  try {
    assert.deepEqual(composer().files, [book]);
    let sending!: Promise<void>;
    await act(async () => { sending = composer().send(); });
    assert.equal(started, 2);
    await read();
    assert.equal(composer().text, '');
    await act(async () => {
      saves[1]?.resolve();
      await sending;
    });
    assert.equal(sent.length, 1);
    assert.deepEqual(server.repository.queueView(id, now)?.items, []);
    assert.equal(error(), null);
    assert.equal(composer().text, '');
    assert.deepEqual(composer().files, []);
  } finally {
    await close();
  }
});

it('never lets the lost yes answer the proposal that came after it', async () => {
  const { server, storage, sent, next, id, now, composer, error, close } = await loseYes();
  try {
    await act(async () => { await composer().send(); });
    assert.equal(composer().text, '');
    assert.equal(error(), null);
    assert.equal(sent.length, 1);
    assert.deepEqual(server.repository.queueView(id, now)?.items, []);
    assert.equal(storage.proposals().open(id)?.snapshot.id, next);
  } finally {
    await close();
  }
});

it('keeps a text and a file changed after the unclear send when the chat shows the message', async () => {
  const { sent, read, composer, error, close } = await loseYes();
  const file: AssistantFile = { id: 'later', name: 'later.pdf', status: 'Attached' };
  try {
    await act(async () => {
      composer().setText('Also the second person');
      composer().setFiles([file]);
    });
    await read();
    assert.equal(composer().text, 'Also the second person');
    assert.deepEqual(composer().files, [file]);
    assert.equal(error(), null);
    assert.equal(sent.length, 1);
  } finally {
    await close();
  }
});
