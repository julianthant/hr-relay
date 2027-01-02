import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, it, vi } from 'vitest';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { createHistoryStore, reload } from '../../../../src/dashboard/surfaces/assistant/assistant-history-store.js';
import { ASSISTANT_FAILURES } from '../../../../src/models/dashboard/assistant.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';

const servers: ReturnType<typeof assistantHistoryServer>[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

async function peerSelectsDuringBoot() {
  const server = assistantHistoryServer(), { client } = server, chosen = randomUUID(), stale = randomUUID();
  servers.push(server);
  for (const conversationId of [chosen, stale]) await client.assistantHistoryWrite({ operation: 'create', conversationId, title: 'New chat' });
  const row = async (id: string) => (await client.assistantHistory()).chats.find(chat => chat.id === id) ?? assert.fail();
  const assistantHistory = vi.fn(client.assistantHistory.bind(client));
  const assistantConversation = vi.fn(client.assistantConversation.bind(client));
  assistantConversation.mockImplementationOnce(async id => {
    const { revision, editToken } = await row(stale);
    await client.assistantHistoryWrite({ operation: 'rename', conversationId: stale, expectedRevision: revision, expectedEditToken: editToken, title: 'Renamed elsewhere' });
    await client.assistantHistoryWrite({ operation: 'draft', conversationId: chosen, draft: 'Peer draft', composer: 'Peer draft' });
    await client.assistantHistoryWrite({ operation: 'select', conversationId: chosen, expectedRevision: (await row(chosen)).revision });
    return client.assistantConversation(id);
  });
  return { server, chosen, stale, assistantHistory, assistantConversation, racing: { ...client, assistantHistory, assistantConversation } };
}

it('opens the chat another window selected during boot with its saved conversation ready to edit', async () => {
  const { server, chosen, stale, assistantHistory, assistantConversation, racing } = await peerSelectsDuringBoot();
  const history = await createAssistantHistory(racing, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  assert.equal(history.chats.selectedId?.(), chosen);
  assert.equal(history.has(chosen), true);
  assert.deepEqual(assistantConversation.mock.calls.map(([id]) => id), [stale, chosen]);
  assert.equal(assistantHistory.mock.calls.length, 2);
  assert.equal(history.chats.read().find(chat => chat.id === stale)?.title, 'Renamed elsewhere');
  assert.equal(history.revision(chosen), (await server.client.assistantConversation(chosen)).revision);
  const draft = history.draft(chosen);
  assert.equal(draft.read(), 'Peer draft');
  draft.retain('Typed after boot');
  await vi.waitFor(async () => assert.equal((await server.client.assistantConversation(chosen)).composer, 'Typed after boot'));
  assert.equal(history.notice(), '');
});

it('publishes nothing when boot is cancelled while the newly selected conversation is held', async () => {
  const { server, chosen, assistantConversation, racing } = await peerSelectsDuringBoot(), cancel = new AbortController();
  assistantConversation.mockReturnValueOnce(Promise.withResolvers<never>().promise);
  const store = createHistoryStore(racing, server.profileId, cancel.signal), { view } = store;
  const loading = Promise.allSettled([reload(store)]);
  await vi.waitFor(() => assert.equal(assistantConversation.mock.calls.at(1)?.[0], chosen));
  cancel.abort();
  assert.deepEqual((await loading).map(({ status }) => status), ['rejected']);
  assert.equal(store.view, view);
  assert.equal(store.conversations.size, 0);
});

it.each<[string, { revision?: number; id?: string }]>([
  ['an older revision', { revision: 1 }],
  ['another chat', { id: randomUUID() }],
])('refuses %s for the newly selected conversation before publishing it', async (_, wrong) => {
  const { server, chosen, assistantConversation, racing } = await peerSelectsDuringBoot();
  assistantConversation.mockImplementationOnce(async id => ({ ...await server.client.assistantConversation(id), ...wrong }));
  const store = createHistoryStore(racing, server.profileId, new AbortController().signal), { view } = store;
  await assert.rejects(reload(store), { message: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE });
  assert.equal(assistantConversation.mock.calls.at(1)?.[0], chosen);
  assert.equal(store.view, view);
  assert.equal(store.conversations.size, 0);
});
