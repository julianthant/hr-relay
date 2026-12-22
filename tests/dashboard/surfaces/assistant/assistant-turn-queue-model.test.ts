import assert from 'node:assert/strict';
import { it } from 'vitest';
import {
  ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, type AssistantM1ConversationWire, type AssistantTurnOperation,
} from '../../../../src/models/dashboard/assistant.js';
import type { AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { createAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import type { AssistantView } from '../../../../src/dashboard/surfaces/assistant/assistant-origin-model.js';
import { ASSISTANT_UNKNOWN_NOTICE } from '../../../../src/dashboard/surfaces/assistant/assistant-model.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';

const PREFERENCE = { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } as const;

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

function settleInServer(
  server: ReturnType<typeof assistantHistoryServer>,
  conversationId: string,
  operation: Extract<AssistantTurnOperation, { operation: 'enqueue' }>,
  replyText: string,
): void {
  const view = server.repository.conversation(conversationId, server.now());
  assert.ok(view);
  const accepted = server.repository.accept({
    conversationId, expectedRevision: view.revision,
    messageId: operation.request.messageId, text: operation.request.message, modelText: operation.request.message,
    subjectRef: operation.request.subjectRef ?? null, attachments: [], proposalAnswer: null, now: server.now(), queued: true,
  });
  assert.equal(accepted.state, 'accepted');
  const usage = { state: 'measured' as const, callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  server.repository.settle(accepted, {
    delivery: 'answered', usage,
    reply: { id: crypto.randomUUID(), kind: 'answer', parts: [{ kind: 'text', runs: [{ kind: 'plain', text: replyText }] }], modelText: replyText },
  }, server.now());
}

it.each([
  { label: 'typed yes approval', message: 'yes', chain: false, reply: 'Started approved dry run.' },
  { label: 'running chain', message: 'Check and prepare separation', chain: true, reply: 'Chain finished.' },
  { label: 'queued message', message: 'Why did this run stop?', chain: false, reply: 'Stopped at review.' },
])('never stops a $label on screen change and retains origin labels until reload', async ({ message, chain, reply }) => {
  const operations: AssistantTurnOperation[] = [];
  let activeId: string | null = null;
  const fixture = await queueController({ view: 'queue', subjectRef: 'run_alpha_1', runLabel: 'PL00000001' }, server => ({
    async assistantConversation(id): Promise<AssistantM1ConversationWire> {
      const base = await server.client.assistantConversation(id);
      const queue = server.repository.queueView(id, server.now());
      assert.ok(queue);
      return {
        ...base, turnQueue: { ...queue, activeId },
        ...(chain && activeId !== null ? { chain: { id: activeId, state: 'running', parts: [{ kind: 'text', runs: [{ kind: 'plain', text: 'Step 1 running' }] }] } } : {}),
      };
    },
    async assistantChangeTurn(operation) {
      operations.push(operation);
      if (operation.operation === 'enqueue') {
        server.repository.changeQueue(operation, server.now(), PREFERENCE);
        activeId = operation.request.messageId;
      }
      return { state: 'updated' };
    },
  }));
  try {
    await fixture.controller.enqueue(message, 'ask', []);
    const enqueued = operations[0];
    assert.ok(enqueued && enqueued.operation === 'enqueue');
    assert.equal(fixture.controller.snapshot().queuedOrigins?.[enqueued.request.messageId]?.view, 'queue');

    fixture.controller.bind({ authority: 'selected', view: 'run-logs', subjectRef: 'run_beta_1', runLabel: 'PL00000002' });
    fixture.controller.bind({ authority: 'selected', view: 'explorer', subjectRef: undefined, runLabel: undefined });
    await fixture.controller.refreshQueue(new AbortController().signal);
    assert.equal(fixture.controller.snapshot().turnQueue?.activeId, enqueued.request.messageId, 'the turn stays active on the new screen');
    if (chain) assert.equal(fixture.controller.snapshot().messages.at(-1)?.origin?.view, 'queue');

    activeId = null;
    settleInServer(fixture.server, fixture.id, enqueued, reply);
    await fixture.controller.refreshQueue(new AbortController().signal);
    assert.deepEqual(operations.map(({ operation }) => operation), ['enqueue'], 'changing screens sends no other queue operation');
    const messages = fixture.controller.snapshot().messages;
    assert.equal(messages.at(-1)?.text, reply);
    for (const entry of [messages[0], messages.at(-1)]) {
      assert.ok(entry);
      assert.equal(entry.origin?.view, 'queue');
      assert.equal(entry.origin?.runLabel, 'PL00000001');
    }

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
  let dropNextMutation = true;
  const fixture = await queueController({ view: 'run-checks' }, server => ({
    async assistantConversation(id) {
      if (failReads) throw new TypeError('readback unavailable');
      return { ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantChangeTurn(operation) {
      sent.push(operation);
      if (dropNextMutation) throw new TypeError('lost mutation response');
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

it.each([
  { change: 'nothing', next: { view: 'run-logs', subjectRef: 'run_alpha_1' } },
  { change: 'another screen', next: { view: 'explorer', subjectRef: 'run_alpha_1' } },
  { change: 'a newer revision of the same run', next: { view: 'explorer', subjectRef: 'run_alpha_2' } },
] as const)('reconciles a landed enqueue on retry after $change without sending a second copy', async ({ next }) => {
  const sent: AssistantTurnOperation[] = [];
  let failReads = false;
  const fixture = await queueController({ view: 'run-logs', subjectRef: 'run_alpha_1' }, server => ({
    async assistantConversation(id) {
      if (failReads) throw new TypeError('readback unavailable');
      return { ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantChangeTurn(operation) {
      sent.push(operation);
      throw new TypeError('lost mutation response');
    },
  }));
  try {
    failReads = true;
    await assert.rejects(() => fixture.controller.enqueue('Check again', 'ask', []), { message: ASSISTANT_UNKNOWN_NOTICE });
    const first = sent[0];
    assert.ok(first?.operation === 'enqueue');
    fixture.server.repository.changeQueue(first, fixture.server.now(), PREFERENCE);
    failReads = false;
    fixture.controller.bind({ authority: 'selected', ...next });
    await fixture.controller.refreshQueue(new AbortController().signal);
    await fixture.controller.enqueue('Check again', 'ask', []);
    assert.equal(sent.length, 1);
    assert.equal(fixture.controller.snapshot().turnQueue?.items.length, 1);
  } finally {
    fixture.controller.retire();
    fixture.server.close();
  }
});
