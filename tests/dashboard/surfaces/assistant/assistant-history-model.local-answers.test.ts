import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, it } from 'vitest';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, ASSISTANT_FAILURES } from '../../../../src/models/dashboard/assistant.js';
import { assistantHistoryServer, captureHistoryEdit } from '../../../support/helpers/dashboard/assistant-history-server.js';

const servers: ReturnType<typeof assistantHistoryServer>[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

async function world() {
  const server = assistantHistoryServer();
  servers.push(server);
  const client = { ...server.client, assistantConversation: async (id: string, signal?: AbortSignal) =>
    ({ ...await server.client.assistantConversation(id, signal), turnQueue: server.repository.queueView(id, server.now()) }) };
  const history = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const id = history.chats.selectedId?.() ?? assert.fail();
  const stored = () => server.repository.conversation(id, server.now()) ?? assert.fail();
  const evidence = async () => {
    const row = (await client.assistantHistory()).chats.find(chat => chat.id === id) ?? assert.fail();
    return { expectedRevision: row.revision, expectedEditToken: row.editToken };
  };
  return { server, client, history, id, stored, evidence };
}
type World = Awaited<ReturnType<typeof world>>;

function answerTurn({ server: { repository, now }, id, stored }: World): string {
  const messageId = randomUUID(), text = 'Explain', reply = 'Here is how.';
  const turn = repository.accept({ conversationId: id, expectedRevision: stored().revision, messageId, text, modelText: text,
    subjectRef: null, attachments: [], proposalAnswer: null, now: now() });
  if (turn.state !== 'accepted') assert.fail('turn not accepted');
  repository.settle(turn, { delivery: 'answered', usage: { state: 'measured', callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    reply: { id: randomUUID(), kind: 'answer', parts: [{ kind: 'text', runs: [{ kind: 'plain', text: reply }] }], modelText: reply } }, now());
  return messageId;
}

it('captures the first Delete after several local answers around a displayed reply', async () => {
  const w = await world(), { server, client, history, id } = w;
  await history.local(id, 'First answer');
  await history.local(id, 'Second answer');
  const messageId = answerTurn(w);
  await history.refresh(id);
  history.displayedTurn(await client.assistantConversation(id), new Map([[messageId, true]]));
  await history.local(id, 'Third answer');
  assert.deepEqual(w.stored().messages.map(message => message.kind), ['inert', 'inert', 'turn', 'answer', 'inert']);
  const edit = await captureHistoryEdit(history, id);
  assert.deepEqual(edit, await w.evidence());
  await history.chats.remove(id, edit);
  assert.deepEqual(server.writes.at(-1), { operation: 'clear', conversationId: id, ...edit });
  assert.equal(server.repository.conversation(id, server.now()), undefined);
});

const peerMessage = ({ client, id, stored }: World) => client.assistantHistoryWrite({
  operation: 'local', conversationId: id, expectedRevision: stored().revision, messageId: randomUUID(), text: 'Peer answer',
});
const beforeAnswer: Record<string, (w: World) => Promise<unknown>> = {
  'message before the local answer': async w => {
    await peerMessage(w);
    await w.history.refresh(w.id);
  },
  'draft before the local answer': ({ client, id }) =>
    client.assistantHistoryWrite({ operation: 'draft', conversationId: id, draft: 'Peer draft', composer: 'Peer composer' }),
  'waiting message before the local answer': async ({ server, id, stored }) => server.repository.changeQueue({
    operation: 'enqueue', expectedQueueRevision: 0,
    request: { conversationId: id, expectedRevision: stored().revision, messageId: randomUUID(), message: 'Peer question' },
  }, server.now(), { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT }),
};

it.each([...Object.keys(beforeAnswer), 'message after the local answer'])('requires a fresh choice when a peer saves a %s', async change => {
  const w = await world(), { server, history, id } = w;
  await history.local(id, 'First answer');
  await beforeAnswer[change]?.(w);
  await history.local(id, 'Second answer');
  if (change === 'message after the local answer') await peerMessage(w);
  const saved = w.stored(), edit = await w.evidence(), count = server.writes.length;
  assert.equal(saved.messages.filter(message => message.kind === 'inert').length, change.startsWith('message') ? 3 : 2);
  await assert.rejects(captureHistoryEdit(history, id), { message: ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE });
  assert.equal(server.writes.length, count);
  assert.deepEqual(w.stored(), saved);
  assert.deepEqual(await captureHistoryEdit(history, id), edit);
});
