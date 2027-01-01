import assert from 'node:assert/strict';
import { it } from 'vitest';
import {
  ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantM1Settlement, type AssistantTurnOperation,
} from '../../../../src/models/dashboard/assistant.js';
import { AssistantHistoryRefusal } from '../../../../src/backend/storage/sqlite/assistant-history.js';
import type { AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { createAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import type { AssistantView } from '../../../../src/dashboard/surfaces/assistant/assistant-origin-model.js';
import { ASSISTANT_UNKNOWN_NOTICE, type AssistantState } from '../../../../src/dashboard/surfaces/assistant/assistant-model.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';

const PREFERENCE = { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } as const;
const USAGE = { state: 'measured', callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;

function proposalReply(text: string): AssistantM1Settlement {
  return { delivery: 'answered', usage: USAGE, reply: { id: crypto.randomUUID(), kind: 'answer',
    parts: [{ kind: 'plan', steps: [{ state: 'waiting-for-yes', runs: [{ kind: 'plain', text }] }] }], modelText: text } };
}

async function queueController(
  binding: Readonly<{ view?: AssistantView; subjectRef?: string; runLabel?: string }>,
  overrides: (server: ReturnType<typeof assistantHistoryServer>) => Partial<Pick<AssistantQueries, 'assistantConversation' | 'assistantChangeTurn'>>,
) {
  const server = assistantHistoryServer();
  const baseClient = {
    ...server.client,
    async assistantConversation(id: string) {
      return { ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantRespond() { throw new Error('unexpected direct send'); },
    ...overrides(server),
  } satisfies AssistantQueries;
  const history = await createAssistantHistory(baseClient, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const id = history.chats.selectedId?.();
  assert.ok(id);
  const controller = createAssistantController(baseClient, { authority: 'selected', ...binding }, {
    conversationId: id,
    read: () => history.read(id),
    retain: state => history.retain(id, state),
    revision: () => history.revision(id),
    receipt: receipt => history.receipt(receipt),
    local: text => history.local(id, text),
    refresh: () => history.refresh(id),
    outcome: messageId => history.outcome(id, messageId),
    observe: history.observe,
    unsaved: () => history.unsaved(),
  });
  return { server, id, controller, baseClient };
}

function acceptInServer(
  server: ReturnType<typeof assistantHistoryServer>,
  conversationId: string,
  operation: Extract<AssistantTurnOperation, { operation: 'enqueue' }>,
) {
  const view = server.repository.conversation(conversationId, server.now());
  assert.ok(view);
  const accepted = server.repository.accept({
    conversationId, expectedRevision: view.revision,
    messageId: operation.request.messageId, text: operation.request.message, modelText: operation.request.message,
    subjectRef: operation.request.subjectRef ?? null, attachments: [], proposalAnswer: null, now: server.now(), queued: true,
  });
  assert.equal(accepted.state, 'accepted');
  return accepted;
}

function settleInServer(server: ReturnType<typeof assistantHistoryServer>, accepted: ReturnType<typeof acceptInServer>, replyText: string): void {
  server.repository.settle(accepted, {
    delivery: 'answered', usage: USAGE,
    reply: { id: crypto.randomUUID(), kind: 'answer', parts: [{ kind: 'text', runs: [{ kind: 'plain', text: replyText }] }], modelText: replyText },
  }, server.now());
}

function assertOrigins(messages: AssistantState['messages'], reply: string): void {
  assert.equal(messages.at(-1)?.text, reply);
  for (const entry of [messages[0], messages.at(-1)]) {
    assert.ok(entry);
    assert.equal(entry.origin?.view, 'queue');
    assert.equal(entry.origin?.runLabel, 'PL00000001');
  }
}

it.each([
  { label: 'typed yes message', message: 'yes', chain: false, reply: 'Received yes.' },
  { label: 'running chain', message: 'Check and prepare separation', chain: true, reply: 'Chain done.' },
  { label: 'queued message', message: 'Why did this run stop?', chain: false, reply: 'Stopped at review.' },
])('never stops a $label on screen change and retains origin labels until reload', async ({ message, chain, reply }) => {
  const operations: AssistantTurnOperation[] = [];
  const chainId = crypto.randomUUID();
  const fixture = await queueController({ view: 'queue', subjectRef: 'run_alpha_1', runLabel: 'PL00000001' }, server => ({
    async assistantConversation(id): Promise<AssistantM1ConversationWire> {
      const base = await server.client.assistantConversation(id);
      const queue = server.repository.queueView(id, server.now());
      assert.ok(queue);
      return {
        ...base, turnQueue: queue,
        ...(chain && queue.activeId !== null ? { chain: { id: chainId, state: 'running', parts: [{ kind: 'text', runs: [{ kind: 'plain', text: 'Step 1 running' }] }] } } : {}),
      };
    },
    async assistantChangeTurn(operation) {
      operations.push(operation);
      if (operation.operation === 'enqueue') {
        server.repository.changeQueue(operation, server.now(), PREFERENCE);
      }
      return { state: 'updated' };
    },
  }));
  try {
    await fixture.controller.enqueue(message, 'ask', []);
    const enqueued = operations[0];
    assert.ok(enqueued && enqueued.operation === 'enqueue');

    const queued = message === 'Why did this run stop?';
    const accepted = queued ? undefined : acceptInServer(fixture.server, fixture.id, enqueued);
    await fixture.controller.refreshQueue(new AbortController().signal);
    fixture.controller.bind({ authority: 'selected', view: 'run-logs', subjectRef: 'run_beta_1', runLabel: 'PL00000002' });
    fixture.controller.bind({ authority: 'selected', view: 'explorer', subjectRef: undefined, runLabel: undefined });
    await fixture.controller.refreshQueue(new AbortController().signal);
    const queue = fixture.controller.snapshot().turnQueue;
    assert.equal(queue?.activeId, queued ? null : enqueued.request.messageId, 'the active turn remains active on the new screen');
    assert.deepEqual(queue?.items.map(item => item.messageId), queued ? [enqueued.request.messageId] : []);
    if (chain) assert.equal(fixture.controller.snapshot().messages.at(-1)?.origin?.view, 'queue');

    settleInServer(fixture.server, accepted ?? acceptInServer(fixture.server, fixture.id, enqueued), reply);
    await fixture.controller.refreshQueue(new AbortController().signal);
    assert.deepEqual(operations.map(({ operation }) => operation), ['enqueue'], 'changing screens sends no other queue operation');
    assertOrigins(fixture.controller.snapshot().messages, reply);

    const reloadedHistory = await createAssistantHistory(fixture.baseClient, { getItem: () => null, removeItem() {} }, fixture.server.profileId, new AbortController().signal);
    const reloaded = reloadedHistory.read(fixture.id);
    assert.ok(reloaded);
    assert.equal(reloaded.messages.every(entry => entry.origin === undefined), true, 'reloaded messages carry no screen claim');
  } finally {
    fixture.controller.retire();
    fixture.server.close();
  }
});

it('refuses when readback fails, recovers when readback proves the earlier message absent, and refuses the late original', async () => {
  const sent: AssistantTurnOperation[] = [];
  let failReads = false;
  let dropNextMutation = true, canDispatch = true;
  const release = Promise.withResolvers<void>();
  const fixture = await queueController({ view: 'run-checks' }, server => ({
    async assistantConversation(id) {
      if (failReads) throw new TypeError('readback unavailable');
      if (!dropNextMutation) await release.promise;
      return { ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantChangeTurn(operation) {
      sent.push(operation);
      if (dropNextMutation) throw new TypeError('lost mutation response');
      assert.ok(operation.operation === 'enqueue');
      try {
        server.repository.changeQueue(operation, server.now(), PREFERENCE);
        return { state: 'updated' };
      } catch {
        return { state: 'refused', code: 'ASSISTANT_CONVERSATION_STALE' };
      }
    },
  }));
  try {
    failReads = true;
    await assert.rejects(() => fixture.controller.enqueue('Check again', 'ask', []), { message: ASSISTANT_UNKNOWN_NOTICE });
    assert.equal(sent.length, 1);
    fixture.controller.bind({ authority: 'selected', view: 'run-logs' });
    await assert.rejects(() => fixture.controller.enqueue('Check again', 'ask', []), { message: ASSISTANT_UNKNOWN_NOTICE });
    assert.equal(sent.length, 1, 'failed readback keeps refusing without resending');
    failReads = false;
    dropNextMutation = false;
    const held = fixture.controller.enqueue('Draft while access changes', 'ask', [], {
      revision: fixture.controller.displayedRevision(), spreadsheets: [], canDispatch: () => canDispatch,
    });
    canDispatch = false;
    release.resolve();
    assert.equal(await held, 'held');
    assert.equal(sent.length, 1, 'settled readback does not send while account access is held');
    await fixture.controller.enqueue('Check logs instead', 'ask', []);
    assert.equal(sent.length, 2, 'absent readback clears unresolved and sends the new message with the read revision');
    const first = sent[0], second = sent[1];
    assert.ok(first?.operation === 'enqueue' && second?.operation === 'enqueue');
    assert.equal(second.expectedQueueRevision, 0);
    assert.equal(fixture.controller.snapshot().turnQueue?.items.length, 1);
    assert.equal(fixture.controller.snapshot().turnQueue?.items[0]?.messageId, second.request.messageId);

    assert.throws(() => fixture.server.repository.changeQueue(first, fixture.server.now(), PREFERENCE), /ASSISTANT_CONVERSATION_STALE/u,
      'arrival order 1: late original is refused after new send lands first');
    assert.equal(fixture.server.repository.queueView(fixture.id, fixture.server.now())?.items.length, 1);
  } finally {
    release.resolve();
    fixture.controller.retire();
    fixture.server.close();
  }
});

it('refuses the new send when the delayed original lands first after an absent readback', async () => {
  const order2Sent: AssistantTurnOperation[] = [];
  let order2FailReads = false;
  let order2Drop = true;
  const order2 = await queueController({ view: 'run-checks' }, server => ({
    async assistantConversation(id) {
      if (order2FailReads) throw new TypeError('readback unavailable');
      return { ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantChangeTurn(operation) {
      order2Sent.push(operation);
      if (order2Drop) throw new TypeError('lost mutation response');
      if (order2Sent.length === 2) {
        const delayedOriginal = order2Sent[0];
        assert.ok(delayedOriginal?.operation === 'enqueue');
        server.repository.changeQueue(delayedOriginal, server.now(), PREFERENCE);
      }
      assert.ok(operation.operation === 'enqueue');
      try {
        server.repository.changeQueue(operation, server.now(), PREFERENCE);
        return { state: 'updated' };
      } catch {
        return { state: 'refused', code: 'ASSISTANT_CONVERSATION_STALE' };
      }
    },
  }));
  try {
    order2FailReads = true;
    await assert.rejects(() => order2.controller.enqueue('First send', 'ask', []), { message: ASSISTANT_UNKNOWN_NOTICE });
    order2FailReads = false;
    order2Drop = false;
    order2.controller.bind({ authority: 'selected', view: 'run-logs' });
    await assert.rejects(() => order2.controller.enqueue('Second send', 'ask', []), /stale|reload|out of date/iu);
    const items = order2.server.repository.queueView(order2.id, order2.server.now())?.items ?? [];
    assert.equal(items.length, 1, 'arrival order 2: late original landing first refuses the new send so only one message exists');
    assert.equal(items[0]?.message, 'First send');
  } finally {
    order2.controller.retire();
    order2.server.close();
  }
});

const receivedNotice = 'Your earlier message was received. Send again only if you want to send it a second time.';

type Prior = 'queued' | 'refused' | 'edited' | 'proposal';

function settlePrior(fixture: Awaited<ReturnType<typeof queueController>>, prior: Prior, first: Extract<AssistantTurnOperation, { operation: 'enqueue' }>, now: string): void {
  const { repository } = fixture.server;
  if (prior === 'edited') {
    const queue = repository.queueView(fixture.id, now);
    assert.ok(queue);
    repository.changeQueue({ operation: 'edit', conversationId: fixture.id, expectedQueueRevision: queue.revision,
      messageId: first.request.messageId, message: 'Check logs instead' }, now);
  }
  if (prior === 'refused' || prior === 'proposal') {
    const accepted = acceptInServer(fixture.server, fixture.id, first);
    if (prior === 'refused') repository.settle(accepted, { delivery: 'refused', code: 'ASSISTANT_USAGE_LIMIT', usage: USAGE }, now);
    else repository.settle(accepted, proposalReply('Review the next dry run'), now);
  }
}

function assertPrior(before: AssistantState, prior: Prior): void {
  if (prior === 'refused') assert.equal(before.messages.at(-1)?.text, ASSISTANT_FAILURES.ASSISTANT_USAGE_LIMIT);
  if (prior === 'proposal') {
    assert.equal(before.messages.at(-1)?.text, 'Review the next dry run');
    assert.equal(before.messages.at(-1)?.parts?.[0]?.kind, 'plan');
  }
  if (prior === 'edited') assert.equal(before.turnQueue?.items[0]?.message, 'Check logs instead');
}

it.each([
  { change: 'nothing', next: { view: 'run-logs', subjectRef: 'run_alpha_1' }, mode: 'ask', prior: 'queued' },
  { change: 'another screen', next: { view: 'explorer', subjectRef: 'run_alpha_1' }, mode: 'ask', prior: 'queued' },
  { change: 'a newer revision of the same run', next: { view: 'explorer', subjectRef: 'run_alpha_2' }, mode: 'ask', prior: 'queued' },
  { change: 'another run', next: { view: 'run-logs', subjectRef: 'run_beta_1' }, mode: 'ask', prior: 'queued' },
  { change: 'approval mode', next: { view: 'run-logs', subjectRef: 'run_alpha_1' }, mode: 'full-access', prior: 'queued' },
  { change: 'an earlier refusal', next: { view: 'run-logs', subjectRef: 'run_alpha_1' }, mode: 'ask', prior: 'refused' },
  { change: 'a queued edit', next: { view: 'run-logs', subjectRef: 'run_alpha_1' }, mode: 'ask', prior: 'edited' },
  { change: 'a newer proposal', next: { view: 'run-logs', subjectRef: 'run_alpha_1' }, mode: 'ask', prior: 'proposal' },
] as const)('shows the received notice after $change and sends a deliberate repeat once', async ({ next, mode, prior }) => {
  const sent: AssistantTurnOperation[] = [];
  let failReads = false;
  const fixture = await queueController({ view: 'run-logs', subjectRef: 'run_alpha_1' }, server => ({
    async assistantConversation(id) {
      if (failReads) throw new TypeError('readback unavailable');
      return { ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantChangeTurn(operation) {
      sent.push(operation);
      assert.ok(operation.operation === 'enqueue');
      server.repository.changeQueue(operation, server.now(), PREFERENCE);
      if (failReads) throw new TypeError('lost mutation response');
      return { state: 'updated' };
    },
  }));
  const message = prior === 'proposal' ? 'yes' : 'Check again';
  try {
    const { repository } = fixture.server;
    const now = fixture.server.now();
    if (prior === 'proposal') {
      const view = repository.conversation(fixture.id, now);
      assert.ok(view);
      const prepared = repository.accept({ conversationId: fixture.id, expectedRevision: view.revision, messageId: crypto.randomUUID(),
        text: 'Prepare a dry run', modelText: 'Prepare a dry run', subjectRef: null, attachments: [], proposalAnswer: null, now });
      assert.equal(prepared.state, 'accepted');
      repository.settle(prepared, proposalReply('Review the first dry run'), now);
      await fixture.controller.refreshQueue(new AbortController().signal);
      assert.equal(fixture.controller.snapshot().messages.at(-1)?.text, 'Review the first dry run');
    }
    fixture.controller.action({ type: 'edit', value: message });
    failReads = true;
    await assert.rejects(() => fixture.controller.enqueue(message, 'ask', []), { message: ASSISTANT_UNKNOWN_NOTICE });
    const first = sent[0];
    assert.ok(first?.operation === 'enqueue');
    settlePrior(fixture, prior, first, now);
    failReads = false;
    fixture.controller.bind({ authority: 'selected', ...next });
    await fixture.controller.refreshQueue(new AbortController().signal);
    const before = fixture.controller.snapshot();
    assertPrior(before, prior);
    await assert.rejects(() => fixture.controller.enqueue(message, mode, []), { message: receivedNotice, code: 'ASSISTANT_EARLIER_MESSAGE_RECEIVED' });
    assert.equal(fixture.controller.snapshot().draft, message);
    assert.equal(sent.length, 1);
    assert.deepEqual(fixture.controller.snapshot(), before);
    await fixture.controller.enqueue(message, mode, []);
    assert.equal(sent.length, 2);
    const repeated = sent[1];
    assert.ok(repeated?.operation === 'enqueue');
    assert.notEqual(repeated.request.messageId, first.request.messageId);
    assert.equal(repeated.request.message, message);
    assert.equal(repeated.request.subjectRef, next.subjectRef);
    assert.equal(repeated.request.approvalMode, mode);
    assert.equal(repeated.request.expectedRevision, repository.conversation(fixture.id, now)?.revision);
    if (prior === 'proposal') {
      assert.ok(repeated.request.expectedRevision > first.request.expectedRevision);
      assert.equal(repository.queueHead(fixture.id, now)?.mayAnswer, true);
    }
    const items = repository.queueView(fixture.id, now)?.items;
    assert.deepEqual(items?.map(item => item.messageId), prior === 'queued' || prior === 'edited'
      ? [first.request.messageId, repeated.request.messageId] : [repeated.request.messageId]);
    assert.deepEqual(fixture.controller.snapshot().turnQueue?.items, items);
  } finally {
    fixture.controller.retire();
    fixture.server.close();
  }
});

it.each(['text', 'attachments', 'same attachments'] as const)('reconciles a landed unknown enqueue with %s', async change => {
  const sent: AssistantTurnOperation[] = [];
  let failReads = false;
  const fixture = await queueController({ view: 'run-logs' }, server => ({
    async assistantConversation(id) {
      if (failReads) throw new TypeError('readback unavailable');
      return { ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantChangeTurn(operation) {
      sent.push(operation);
      assert.ok(operation.operation === 'enqueue');
      try { server.repository.changeQueue(operation, server.now(), PREFERENCE); }
      catch (error) {
        assert.ok(error instanceof AssistantHistoryRefusal);
        return { state: 'refused', code: error.code };
      }
      if (failReads) throw new TypeError('lost mutation response');
      return { state: 'updated' };
    },
  }));
  try {
    fixture.controller.action({ type: 'edit', value: 'Check again' });
    const firstAttachments = change === 'text' ? [] : [stageNotes(fixture.server, fixture.id)];
    failReads = true;
    await assert.rejects(() => fixture.controller.enqueue('Check again', 'ask', firstAttachments), { message: ASSISTANT_UNKNOWN_NOTICE });
    failReads = false;
    if (change === 'same attachments') {
      await assert.rejects(() => fixture.controller.enqueue('Check again', 'ask', firstAttachments), { message: receivedNotice });
      assert.equal(sent.length, 1);
      await assert.rejects(() => fixture.controller.enqueue('Check again', 'ask', firstAttachments), { message: ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNAVAILABLE });
      assert.equal(sent.length, 2);
      assert.equal(fixture.controller.snapshot().draft, 'Check again');
      assert.equal(fixture.controller.snapshot().turnQueue?.items.length, 1);
      return;
    }
    const message = change === 'text' ? 'Check logs instead' : 'Check again';
    const attachments = change === 'attachments' ? [stageNotes(fixture.server, fixture.id)] : [];
    await fixture.controller.enqueue(message, 'ask', attachments);
    assert.equal(sent.length, 2);
    const items = fixture.server.repository.queueView(fixture.id, fixture.server.now())?.items;
    assert.deepEqual(items?.map(item => item.message), ['Check again', message]);
    const second = sent[1];
    assert.ok(second?.operation === 'enqueue');
    assert.deepEqual(second.request.attachments ?? [], attachments);
    assert.deepEqual(fixture.controller.snapshot().turnQueue?.items, items);
  } finally {
    fixture.controller.retire();
    fixture.server.close();
  }
});

function stageNotes(server: ReturnType<typeof assistantHistoryServer>, conversationId: string): string {
  const id = crypto.randomUUID();
  server.repository.stage({ id, conversationId, mediaType: 'text/plain', name: 'Notes.txt', bytes: new TextEncoder().encode('synthetic notes'), now: server.now() });
  return id;
}
