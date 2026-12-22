import assert from 'node:assert/strict';
import { it } from 'vitest';
import { isTypedYes } from '../../../../src/backend/assistant/typed-proposals.js';
import { AssistantHistoryRefusal } from '../../../../src/backend/storage/sqlite/assistant-history.js';
import type { AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { createAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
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

it('refuses a yes sent before a new proposal was shown and binds it only on the next press', async () => {
  const server = assistantHistoryServer();
  const { repository } = server;
  const sent: Enqueue[] = [];
  let failReads = false;
  const client = {
    ...server.client,
    async assistantConversation(id: string) {
      if (failReads) throw new TypeError('readback unavailable');
      return { ...await server.client.assistantConversation(id), turnQueue: repository.queueView(id, server.now()) };
    },
    async assistantChangeTurn(operation) {
      assert.ok(operation.operation === 'enqueue');
      sent.push(operation);
      try {
        repository.changeQueue(operation, server.now(), { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT }, isTypedYes(operation.request.message));
      } catch (error) {
        assert.ok(error instanceof AssistantHistoryRefusal);
        return { state: 'refused', code: error.code };
      }
      if (failReads) throw new TypeError('lost mutation response');
      return { state: 'updated' };
    },
    async assistantRespond() { throw new Error('unexpected direct send'); },
  } satisfies AssistantQueries;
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
