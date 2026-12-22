import assert from 'node:assert/strict';
import { it, vi } from 'vitest';
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, type AssistantScreen, type AssistantTurnOperation } from '../../../../src/models/dashboard/assistant.js';
import type { AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { createAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { ASSISTANT_UNKNOWN_NOTICE } from '../../../../src/dashboard/surfaces/assistant/assistant-model.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';

async function queueController(
  screen: AssistantScreen | undefined,
  overrides: (server: ReturnType<typeof assistantHistoryServer>) => Partial<Pick<AssistantQueries, 'assistantConversation' | 'assistantChangeTurn'>>,
) {
  const server = assistantHistoryServer();
  const baseClient: AssistantQueries = {
    ...server.client,
    async assistantConversation(id: string) {
      return { ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantRespond() { throw new Error('unexpected direct send'); },
    ...overrides(server),
  };
  const history = await createAssistantHistory(baseClient, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const id = history.chats.selectedId?.();
  assert.ok(id);
  const controller = createAssistantController(baseClient, { authority: 'selected', screen }, {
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
  return { server, id, controller };
}

it('stops an active queued turn when the operator moves to another screen', async () => {
  const operations: AssistantTurnOperation[] = [];
  let activeId: string | null = null;
  const fixture = await queueController('run-checks', server => ({
    async assistantConversation(id) {
      const base = await server.client.assistantConversation(id);
      const queue = server.repository.queueView(id, server.now());
      assert.ok(queue);
      return { ...base, turnQueue: { ...queue, activeId } };
    },
    async assistantChangeTurn(operation) {
      operations.push(operation);
      if (operation.operation === 'enqueue') activeId = operation.request.messageId;
      return { state: 'updated' };
    },
  }));
  try {
    await fixture.controller.enqueue('Check again', 'ask', []);
    assert.equal(fixture.controller.snapshot().turnQueue?.activeId, activeId);
    fixture.controller.bind({ authority: 'selected', screen: 'run-checks' });
    assert.equal(operations.filter(op => op.operation === 'stop').length, 0);
    fixture.controller.bind({ authority: 'selected', screen: 'run-logs' });
    await vi.waitFor(() => assert.equal(operations.filter(op => op.operation === 'stop').length, 1));
    const stop = operations.find(op => op.operation === 'stop');
    assert.deepEqual(stop, { operation: 'stop', conversationId: fixture.id, messageId: activeId });
    fixture.controller.bind({ authority: 'selected', screen: 'queue' });
    await Promise.resolve();
    assert.equal(operations.filter(op => op.operation === 'stop').length, 1);
  } finally {
    fixture.controller.retire();
    fixture.server.close();
  }
});

it('says the outcome is unknown and never resends or duplicates when screen or request changes after an unknown enqueue', async () => {
  const preference = { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } as const;
  const sent: AssistantTurnOperation[] = [];
  let failReads = false;
  const fixture = await queueController('run-checks', server => ({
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
    assert.equal(sent.length, 1);

    fixture.controller.bind({ authority: 'selected', screen: 'run-logs' });
    await assert.rejects(() => fixture.controller.enqueue('Check again', 'ask', []), { message: ASSISTANT_UNKNOWN_NOTICE });
    assert.equal(sent.length, 1, 'never resends on another screen while readback fails');

    failReads = false;
    await assert.rejects(() => fixture.controller.enqueue('Check again', 'ask', []), { message: ASSISTANT_UNKNOWN_NOTICE });
    assert.equal(sent.length, 1, 'never resends when readback still cannot prove the earlier send settled');

    await assert.rejects(() => fixture.controller.enqueue('Different question', 'ask', []), { message: ASSISTANT_UNKNOWN_NOTICE });
    assert.equal(sent.length, 1, 'never drops an unresolved unknown enqueue for another send');

    const first = sent[0];
    assert.ok(first && first.operation === 'enqueue');
    fixture.server.repository.changeQueue(first, fixture.server.now(), preference);

    await fixture.controller.enqueue('Check again', 'ask', []);
    assert.equal(sent.length, 1, 'reconciling a landed enqueue across screens never repeats it as a second send');
    assert.equal(fixture.controller.snapshot().turnQueue?.items.length, 1);
    assert.equal(fixture.controller.snapshot().turnQueue?.items[0]?.messageId, first.request.messageId);
  } finally {
    fixture.controller.retire();
    fixture.server.close();
  }
});
