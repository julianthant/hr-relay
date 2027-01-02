import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { ASSISTANT_FAILURES, ASSISTANT_HISTORY_BODY_MAX_BYTES, ASSISTANT_HISTORY_METADATA_MAX_UNITS, type AssistantHistoryOperation } from '../../../../src/models/dashboard/assistant.js';
import { historyChats } from '../../../../src/dashboard/surfaces/assistant/assistant-history-chats.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { createHistoryStore, observe, reload } from '../../../../src/dashboard/surfaces/assistant/assistant-history-store.js';
import { assistantNeeds } from '../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js';
import { importBatches } from '../../../../src/dashboard/surfaces/assistant/assistant-history-convert.js';
import { ASSISTANT_PROPOSAL_CAPTION } from '../../../../src/dashboard/surfaces/assistant/assistant-transcript-model.js';
import { assistantHistoryServer, captureHistoryEdit } from '../../../support/helpers/dashboard/assistant-history-server.js';

const servers: ReturnType<typeof assistantHistoryServer>[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });
function world() {
  const server = assistantHistoryServer(); servers.push(server);
  const bytes = new Map<string, string>(), key = 'relay-assistant-history:' + server.profileId;
  const storage = { getItem: (name: string) => bytes.get(name) ?? null, removeItem(name: string) { bytes.delete(name); } };
  const open = () => createAssistantHistory(server.client, storage, server.profileId, new AbortController().signal);
  return { server, bytes, key, storage, open };
}
type OldMessage = { id: string; role: 'operator' | 'assistant'; text: string };
const transcript = (messages: OldMessage[], extra: { draft?: string; composer?: string; interrupted?: boolean; proposalExpired?: boolean } = {}) =>
  ({ draft: extra.draft ?? '', composer: extra.composer ?? '', messages, sequence: messages.length, interrupted: extra.interrupted ?? false, proposalExpired: extra.proposalExpired ?? false });
const oldChat = (id: string, title: string) => ({ id, title, minutes: 3, group: 'Today' as const });
const imports = (writes: readonly unknown[]) => writes.filter((write): write is Extract<AssistantHistoryOperation, { operation: 'import' }> =>
  typeof write === 'object' && write !== null && 'operation' in write && write.operation === 'import');

it('keeps the displayed baseline when selecting the first imported chat without a saved selection', async () => {
  const w = world(), id = randomUUID();
  for (const batch of importBatches(id, 'Imported', undefined)) await w.server.client.assistantHistoryWrite(batch);
  assert.equal((await w.server.client.assistantHistory()).selectedId, null);
  const history = await w.open();
  assert.equal(history.chats.selectedId?.(), id);
  const draft = history.draft(id);
  assert.equal(draft.read(), '');
  await w.server.client.assistantHistoryWrite({ operation: 'draft', conversationId: id, draft: 'Peer', composer: 'Peer' });
  await history.chats.select?.(id, undefined, undefined, id);
  assert.equal(draft.reconciled(), undefined);
  draft.retain('Local');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal((await w.server.client.assistantConversation(id)).composer, 'Peer');
  assert.equal(draft.read(), 'Local');
});

it('refuses manual edits without a displayed revision even when the chat is cached', async () => {
  const w = world(), history = await w.open();
  const [chat] = history.chats.read();
  assert.ok(chat);
  assert.ok(chat.edit && history.chats.prepareEdit);
  const before = w.server.writes.length, { edit, ...undisplayed } = chat;
  const stale = { message: ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE };
  await assert.rejects(history.chats.prepareEdit(undisplayed), stale);
  await assert.rejects(history.chats.rename(chat.id, 'By hand', edit), stale);
  await assert.rejects(history.chats.remove(chat.id, edit), stale);
  assert.equal(w.server.writes.length, before);
});

it('uses the displayed revision on the first manual rename after a saved local answer', async () => {
  const w = world(), history = await w.open();
  const [chat] = history.chats.read();
  assert.ok(chat);
  await history.local(chat.id, 'Synthetic reply');
  const edit = await captureHistoryEdit(history, chat.id);
  assert.deepEqual(edit, await editEvidence(w.server.client, chat.id));
  await history.chats.rename(chat.id, 'Reviewed chat', edit);
  assert.deepEqual(w.server.writes.at(-1), { operation: 'rename', conversationId: chat.id, ...edit, title: 'Reviewed chat' });
  const stored = await w.server.client.assistantConversation(chat.id);
  assert.equal(stored.title, 'Reviewed chat');
  assert.deepEqual(stored.messages.map(message => message.payload.parts), [
    [{ kind: 'text', runs: [{ kind: 'plain', text: 'Synthetic reply' }] }],
  ]);
});

it('creates one chat for an empty profile and keeps rename, select, drafts and clear on the served rows', async () => {
  const w = world(), store = await w.open();
  const [first] = store.chats.read(); assert.ok(first); assert.equal(first.title, 'New chat'); assert.equal(store.blocked(), false);
  const second = await store.chats.create();
  await store.chats.rename(first.id, '  Useful chat  ', await captureHistoryEdit(store, first.id));
  await store.chats.select?.(first.id);
  await assert.rejects(store.chats.rename(first.id, ' '), /HUB_CHAT_TITLE_INVALID/u);
  store.draft(first.id).retain('unsent composer');
  await new Promise(resolve => setTimeout(resolve, 0));
  const reopened = await w.open();
  assert.equal(reopened.chats.selectedId?.(), first.id);
  assert.deepEqual(reopened.chats.read().map(chat => [chat.id, chat.title]).sort(), [[first.id, 'Useful chat'], [second.id, 'New chat']].sort());
  assert.equal(reopened.draft(first.id).read(), 'unsent composer');
  await reopened.chats.remove(second.id, await captureHistoryEdit(reopened, second.id));
  assert.equal(reopened.has(second.id), false);
  assert.equal(w.server.repository.conversation(second.id, w.server.now()), undefined);
  const stale = await captureHistoryEdit(store, first.id);
  await reopened.chats.rename(first.id, 'Renamed elsewhere', await captureHistoryEdit(reopened, first.id));
  await assert.rejects(store.chats.rename(first.id, 'Stale revision', stale), (error: unknown) => error instanceof Error && error.message === ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
  await store.chats.rename(first.id, 'Saved after the re-read', await captureHistoryEdit(store, first.id));
  assert.equal(w.server.repository.conversation(first.id, w.server.now())?.title, 'Saved after the re-read', 'a refused revision re-reads the served chats');
});

it.each([undefined, null])('refreshes history without submitting a confirmation with %s evidence', async missing => {
  const { server, storage } = world();
  const assistantHistory = vi.fn(server.client.assistantHistory.bind(server.client));
  const history = await createAssistantHistory({ ...server.client, assistantHistory }, storage, server.profileId, new AbortController().signal);
  const own = history.chats.selectedId?.();
  assert.ok(own);
  const start = server.writes.length;
  assistantHistory.mockClear();
  await expect(history.chats.rename(own, 'Unreviewed', missing)).rejects.toThrow(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
  expect(assistantHistory).toHaveBeenCalledTimes(1);
  assistantHistory.mockClear();
  await expect(history.chats.remove(own, missing)).rejects.toThrow(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
  expect(assistantHistory).toHaveBeenCalledTimes(1);
  expect(server.writes.slice(start)).toEqual([]);
  expect(history.has(own)).toBe(true);
});

it('restores served rows: an old card reads as an inert line, a reply keeps its parts, and every turn delivery is stated', async () => {
  const w = world(), id = (await w.open()).chats.read()[0]?.id; assert.ok(id);
  const history = w.server.repository, now = w.server.now();
  const usage = { state: 'measured', callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;
  const words = (text: string) => [{ kind: 'text' as const, runs: [{ kind: 'plain' as const, text }] }];
  const send = (text: string) => {
    const expectedRevision = history.conversation(id, now)?.revision ?? 0;
    const accepted = history.accept({ conversationId: id, expectedRevision, messageId: randomUUID(), text, modelText: text, subjectRef: null, attachments: [], proposalAnswer: null, now });
    if (accepted.state !== 'accepted') assert.fail('turn not accepted');
    return accepted;
  };
  history.settle(send('Prepare a card'), { delivery: 'answered', usage, reply: { id: randomUUID(), kind: 'proposal', actionId: randomUUID(), parts: words(ASSISTANT_PROPOSAL_CAPTION), modelText: 'card' } }, now);
  history.settle(send('Refused one'), { delivery: 'refused', code: 'ASSISTANT_LIMIT', usage }, now);
  history.settle(send('Explain'), { delivery: 'answered', usage, reply: { id: randomUUID(), kind: 'answer', parts: words('Here is how.'), modelText: 'Here is how.' } }, now);
  send('Lost one'); history.settleInterrupted(now);
  const state = (await w.open()).read(id);
  assert.ok(state); assert.equal(state.restored, true); assert.equal(state.turn.state, 'idle');
  assert.deepEqual(state.messages.map(message => message.text), ['Prepare a card', 'This earlier request is no longer available. Ask again.',
    'Refused one', ASSISTANT_FAILURES.ASSISTANT_LIMIT, 'Explain', 'Here is how.', 'Lost one', 'The reply was not saved. Do not resend it; ask again as a new message.']);
  assert.equal(state.messages[1]?.parts, undefined);
  assert.deepEqual(state.messages[5]?.parts, words('Here is how.'));
  assert.deepEqual(state.sessions, []);
  assert.equal(JSON.stringify(state).includes('actionId'), false);
});

it('restores one usage-limit message with the served reset time and preserves the generic refusal without one', async () => {
  const w = world(), store = await w.open(), id = store.chats.read()[0]?.id; assert.ok(id);
  const history = w.server.repository, now = w.server.now(), text = 'ChatGPT usage limit reached. Try again at 2027-01-15 08:00:00 UTC.';
  const parts = [{ kind: 'text' as const, runs: [{ kind: 'plain' as const, text }] }];
  const send = (message: string, reply?: { id: string; kind: 'answer'; modelText: string; parts: typeof parts }) => {
    const turn = history.accept({ conversationId: id, expectedRevision: history.conversation(id, now)?.revision ?? 0,
      messageId: randomUUID(), text: message, modelText: message, subjectRef: null, attachments: [], proposalAnswer: null, now });
    if (turn.state !== 'accepted') assert.fail('turn not accepted');
    history.settle(turn, { delivery: 'refused', code: 'ASSISTANT_USAGE_LIMIT',
      usage: { state: 'unavailable', reason: 'missing', callCount: 1, measuredCallCount: 0, partialInputTokens: 0, partialOutputTokens: 0, partialTotalTokens: 0 },
      ...(reply === undefined ? {} : { reply }) }, now);
    return turn.acceptedTurn.messageId;
  };
  const first = send('Explain', { id: randomUUID(), kind: 'answer', modelText: text, parts });
  const second = send('Summarize');
  assert.deepEqual((await store.outcome(id, first))?.text, text);
  assert.deepEqual((await store.outcome(id, second))?.text, ASSISTANT_FAILURES.ASSISTANT_USAGE_LIMIT);
  assert.deepEqual(store.read(id)?.messages.map(message => message.text),
    ['Explain', text, 'Summarize', ASSISTANT_FAILURES.ASSISTANT_USAGE_LIMIT]);
});

it('imports drafts and a selected chat that is not first, retries a lost select response and deletes the old key only after readback', async () => {
  const w = world(), first = randomUUID(), second = randomUUID();
  w.bytes.set(w.key, JSON.stringify({ format: 1, profileId: w.server.profileId, chats: [oldChat(first, 'First'), oldChat(second, 'Second')], selected: second,
    transcripts: { [first]: transcript([{ id: 'a', role: 'operator', text: 'Hello' }]), [second]: transcript([], { draft: 'panel draft', composer: 'hub draft' }) } }));
  let lose = true;
  w.server.fail(write => { const selected = typeof write === 'object' && write !== null && 'operation' in write && write.operation === 'select';
    if (selected && lose) { lose = false; return 'after'; } return undefined; });
  const failed = await w.open();
  assert.equal(failed.blocked(), true); assert.equal(failed.notice(), ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED); assert.ok(w.bytes.has(w.key));
  const before = w.server.writes.length;
  const store = await w.open();
  assert.equal(store.blocked(), false); assert.equal(w.bytes.has(w.key), false);
  assert.equal(w.server.writes.slice(before).some(write => typeof write === 'object' && write !== null && 'operation' in write && write.operation === 'select'), false);
  assert.equal(store.chats.selectedId?.(), second);
  assert.equal(store.draft(second).read(), 'hub draft'); assert.equal(store.read(second)?.draft, 'panel draft');
  await store.chats.select?.(first);
  assert.deepEqual(store.read(first)?.messages.map(message => message.text), ['Hello']);
});

it('imports a chat larger than one batch through a lost middle and a lost final response with the same identities', async () => {
  const w = world(), id = randomUUID();
  const messages: OldMessage[] = Array.from({ length: 200 }, (_, index) => ({ id: `m${String(index)}`, role: index % 2 === 0 ? 'operator' : 'assistant', text: 'Ω'.repeat(8000) }));
  const old = { format: 1, profileId: w.server.profileId, chats: [oldChat(id, 'Long')], transcripts: { [id]: transcript(messages, { interrupted: true }) } };
  const batches = importBatches(id, 'Long', old.transcripts[id]);
  assert.ok(batches.length >= 3);
  for (const batch of batches) assert.ok(new TextEncoder().encode(JSON.stringify(batch)).length <= ASSISTANT_HISTORY_BODY_MAX_BYTES);
  w.bytes.set(w.key, JSON.stringify(old));
  const lostStarts = [batches[1]?.start, batches.at(-1)?.start];
  w.server.fail(write => {
    const operation = imports([write])[0];
    if (operation !== undefined && operation.start === lostStarts[0]) { lostStarts.shift(); return 'after'; }
    return undefined;
  });
  assert.equal((await w.open()).blocked(), true); assert.ok(w.bytes.has(w.key));
  assert.equal((await w.open()).blocked(), true); assert.ok(w.bytes.has(w.key));
  const store = await w.open();
  assert.equal(store.blocked(), false); assert.equal(w.bytes.has(w.key), false);
  const served = w.server.repository.conversation(id, w.server.now()); assert.ok(served);
  assert.equal(served.messages.length, 200); assert.equal(served.importTotal, 200); assert.equal(served.importNotice, 'unknown');
  assert.deepEqual(served.messages.map(row => row.id), batches.flatMap(batch => batch.messages.map(message => message.messageId)));
  assert.equal(store.read(id)?.messages.at(-1)?.text, "The previous request's outcome is unknown. Do not retry it.");
});

it('keeps a full transcript within the limit with either closing notice', async () => {
  for (const [flag, text] of [['interrupted', "The previous request's outcome is unknown. Do not retry it."], ['proposalExpired', 'The previous request expired. Ask again.']] as const) {
    const w = world(), id = randomUUID();
    const messages: OldMessage[] = Array.from({ length: 200 }, (_, index) => ({ id: `m${String(index)}`, role: 'assistant', text: `Row ${String(index)}` }));
    w.bytes.set(w.key, JSON.stringify({ format: 1, profileId: w.server.profileId, chats: [oldChat(id, 'Full')], transcripts: { [id]: transcript(messages, { [flag]: true }) } }));
    const store = await w.open(); assert.equal(store.blocked(), false);
    const restored = store.read(id)?.messages ?? [];
    assert.equal(restored.length, 201); assert.equal(restored.at(-1)?.text, text); assert.equal(restored.at(-2)?.text, 'Row 199');
  }
});

it('imports repeated restored-proposal identities as distinct rows and an exact retry changes nothing', async () => {
  const w = world(), id = randomUUID();
  const messages: OldMessage[] = [{ id: 'restored-proposal', role: 'assistant', text: 'Expired one' }, { id: 'q', role: 'operator', text: 'Again' },
    { id: 'restored-proposal', role: 'assistant', text: 'Expired two' }];
  const old = transcript(messages), [batch] = importBatches(id, 'Repeats', old); assert.ok(batch);
  assert.equal(new Set(batch.messages.map(message => message.messageId)).size, 3);
  assert.deepEqual(importBatches(id, 'Repeats', old), [batch]);
  w.bytes.set(w.key, JSON.stringify({ format: 1, profileId: w.server.profileId, chats: [oldChat(id, 'Repeats')], transcripts: { [id]: old } }));
  const store = await w.open(); assert.equal(store.blocked(), false);
  const revision = store.revision(id);
  assert.deepEqual(await w.server.client.assistantHistoryWrite(batch), { state: 'saved', conversationId: id, revision });
  assert.deepEqual(store.read(id)?.messages.map(message => message.text), ['Expired one', 'Again', 'Expired two']);
});

it('keeps unparseable, foreign or unsaved source bytes and disables sending', async () => {
  for (const raw of ['{broken', JSON.stringify({ format: 1, profileId: randomUUID(), chats: [], transcripts: {} })]) {
    const w = world(); w.bytes.set(w.key, raw);
    const store = await w.open();
    assert.equal(store.blocked(), true); assert.equal(store.notice(), ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
    assert.equal(w.bytes.get(w.key), raw); assert.equal(w.server.writes.length, 0);
  }
  const large = world(), oversized = JSON.stringify({ format: 1, profileId: large.server.profileId, chats: [], transcripts: {} }) + ' '.repeat(ASSISTANT_HISTORY_METADATA_MAX_UNITS);
  large.bytes.set(large.key, oversized);
  const refused = await large.open();
  assert.equal(refused.blocked(), true); assert.equal(refused.notice(), ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  assert.equal(large.bytes.get(large.key), oversized, 'a source above the metadata budget is kept, not converted'); assert.equal(large.server.writes.length, 0);
  const w = world(), id = randomUUID();
  const raw = JSON.stringify({ format: 1, profileId: w.server.profileId, chats: [oldChat(id, 'Kept')], transcripts: {} });
  w.bytes.set(w.key, raw); w.server.fail(() => 'before');
  const store = await w.open();
  assert.equal(store.blocked(), true); assert.equal(store.notice(), ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED); assert.equal(w.bytes.get(w.key), raw);
  store.draft(id).retain('ignored while blocked'); assert.equal(w.server.writes.length, 1);
});

it('loads only the open conversation at boot and the others when selected', async () => {
  const w = world(), first = await w.open(), a = first.chats.read()[0]?.id; assert.ok(a);
  const b = (await first.chats.create()).id;
  const read: string[] = [];
  const client = { ...w.server.client, assistantConversation: (id: string, signal: AbortSignal) => { read.push(id); return w.server.client.assistantConversation(id, signal); } };
  const store = await createAssistantHistory(client, w.storage, w.server.profileId, new AbortController().signal);
  const open = store.chats.selectedId?.(), other = open === a ? b : a;
  assert.ok(open); assert.deepEqual(read, [open]);
  assert.equal(store.has(other), false);
  await store.chats.select?.(other);
  assert.equal(store.has(other), true);
});

it('reads only the new chat after New chat, and a known chat again only when it changed', async () => {
  let at = Date.now();
  const server = assistantHistoryServer(randomUUID(), () => new Date(at += 1000).toISOString()), read: string[] = [];
  servers.push(server);
  const client = { ...server.client, assistantConversation: (id: string, signal?: AbortSignal) => {
    read.push(id);
    return server.client.assistantConversation(id, signal);
  } };
  const open = () => createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const store = await open();
  const known = [store.chats.selectedId?.() ?? assert.fail(), (await store.chats.create()).id, (await store.chats.create()).id];
  read.splice(0);
  const created = (await store.chats.create()).id;
  assert.deepEqual(read.splice(0), [created]);
  assert.ok(known.every(id => store.has(id)));
  const other = await open();
  await other.chats.select?.(known[0]);
  await other.chats.rename(known[0], 'Renamed elsewhere', await captureHistoryEdit(other, known[0]));
  read.splice(0);
  await store.chats.create();
  assert.ok(read.includes(known[0]));
  assert.equal(read.includes(known[1]), false);
});

async function editEvidence(client: ReturnType<typeof assistantHistoryServer>['client'], id: string) {
  const { revision, editToken } = (await client.assistantHistory()).chats.find(chat => chat.id === id) ?? assert.fail();
  return { expectedRevision: revision, expectedEditToken: editToken };
}

it.each(['New chat', 'a refused selection'])('publishes nothing from the reload after %s when it is replaced while a conversation is held', async earlier => {
  const { server, storage } = world(), { client } = server;
  const assistantHistory = vi.fn(client.assistantHistory.bind(client));
  const assistantConversation = vi.fn(client.assistantConversation.bind(client));
  const store = await createAssistantHistory({ ...client, assistantHistory, assistantConversation }, storage, server.profileId, new AbortController().signal);
  const own = store.chats.selectedId?.() ?? assert.fail();
  const view = store.chats.version?.(), revision = store.revision(own), needs = assistantNeeds.get(), choice = new AbortController();
  await client.assistantHistoryWrite({ operation: 'rename', conversationId: own, ...await editEvidence(client, own), title: 'Renamed elsewhere' });
  assistantHistory.mockImplementationOnce(async () => ({ ...await client.assistantHistory(), needsYou: 3 }));
  assistantConversation.mockClear();
  assistantConversation.mockReturnValueOnce(Promise.withResolvers<never>().promise);
  const replaced = Promise.allSettled([earlier === 'New chat' ? store.chats.create(choice.signal) : store.chats.select?.(own, choice.signal)]);
  await vi.waitFor(() => assert.ok(assistantConversation.mock.calls.length > 0));
  choice.abort();
  assert.deepEqual((await replaced).map(({ status }) => status), ['rejected']);
  assert.equal(store.chats.version?.(), view);
  assert.equal(store.revision(own), revision);
  assert.equal(assistantNeeds.get(), needs);
});

it('keeps the current chat when a newer transcript carries an older queue and accepts a fresh choice', async () => {
  const { server } = world(), { client } = server;
  const assistantConversation = vi.fn(client.assistantConversation.bind(client));
  const store = createHistoryStore({ ...client, assistantConversation }, server.profileId, new AbortController().signal);
  const chats = historyChats(store), { id } = await chats.create(), open = await chats.create();
  const cached = { ...await client.assistantConversation(id), turnQueue: { revision: 3, activeId: null, items: [] } };
  assert.ok(observe(store, cached));
  const view = store.view;
  let revision = 2;
  assistantConversation.mockImplementation(async key => ({
    ...await client.assistantConversation(key), turnQueue: { ...cached.turnQueue, revision },
  }));
  await assert.rejects(chats.select?.(id) ?? assert.fail(), { message: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE });
  assert.equal(store.view, view);
  assert.equal(chats.selectedId?.(), open.id);
  assert.equal(store.conversations.get(id), cached);
  revision = cached.turnQueue.revision;
  await chats.select?.(id);
  assert.equal(chats.selectedId?.(), id);
  assert.ok((store.conversations.get(id)?.revision ?? 0) > cached.revision);
});

it('rejects a transcript behind the served list before publishing a reload', async () => {
  const { server } = world(), { client } = server, conversationId = randomUUID();
  await client.assistantHistoryWrite({ operation: 'create', conversationId, title: 'New chat' });
  const previous = await client.assistantConversation(conversationId);
  await client.assistantHistoryWrite({ operation: 'rename', conversationId, ...await editEvidence(client, conversationId), title: 'Updated chat' });
  const assistantConversation = vi.fn(client.assistantConversation.bind(client)).mockResolvedValueOnce(previous);
  const store = createHistoryStore({ ...client, assistantConversation }, server.profileId, new AbortController().signal);
  const view = store.view, needs = assistantNeeds.get();
  await assert.rejects(reload(store), { message: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE });
  assert.equal(store.view, view);
  assert.equal(store.conversations.size, 0);
  assert.equal(assistantNeeds.get(), needs);
  await reload(store);
  assert.equal(store.view.selectedId, conversationId);
  assert.equal(store.view.chats[0].title, 'Updated chat');
  assert.equal(store.conversations.get(conversationId)?.title, 'Updated chat');
});

it('keeps a newer title and choice that arrive while a reload waits for a conversation', async () => {
  const { server } = world(), { client } = server, other = randomUUID(), open = randomUUID();
  for (const conversationId of [other, open]) await client.assistantHistoryWrite({ operation: 'create', conversationId, title: 'New chat' });
  const assistantConversation = vi.fn(client.assistantConversation.bind(client));
  const assistantHistory = vi.fn(client.assistantHistory.bind(client));
  const store = createHistoryStore({ ...client, assistantConversation, assistantHistory }, server.profileId, new AbortController().signal);
  await reload(store);
  const rename = async (title: string) => {
    await client.assistantHistoryWrite({ operation: 'rename', conversationId: open, ...await editEvidence(client, open), title });
    return client.assistantConversation(open);
  };
  const older = await rename('Older title'), arrival = Promise.withResolvers<typeof older>();
  assistantConversation.mockClear();
  assistantHistory.mockClear();
  assistantConversation.mockReturnValueOnce(arrival.promise);
  const reloading = reload(store);
  await vi.waitFor(() => assert.equal(assistantConversation.mock.calls.length, 1));
  observe(store, await rename('Newest title'));
  assert.ok(observe(store, await client.assistantConversation(other)));
  store.view = { ...store.view, selectedId: other };
  arrival.resolve(older);
  await reloading;
  assert.equal(store.conversations.get(open)?.title, 'Newest title');
  assert.equal(store.view.chats.find(chat => chat.id === open)?.title, 'Newest title');
  assert.equal(store.view.selectedId, other);
  assert.equal(assistantHistory.mock.calls.length, 2);
  assert.equal(assistantConversation.mock.calls.length, 1);
  const served = await client.assistantHistory();
  assert.deepEqual(store.view.chats.find(chat => chat.id === open), served.chats.find(chat => chat.id === open));
});

it('saves the new composer and controller text together on the first edit', async () => {
  const w = world();
  const history = await w.open();
  const [chat] = history.chats.read();
  assert.ok(chat);
  const before = w.server.writes.length;
  history.draft(chat.id).retain('Q');
  assert.deepEqual(w.server.writes.slice(before), [{ operation: 'draft', conversationId: chat.id, draft: 'Q', composer: 'Q' }]);
});
