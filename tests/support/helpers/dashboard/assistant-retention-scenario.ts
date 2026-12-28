import { replyText } from '../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js';
import type { AssistantM1Request } from '../../../../src/models/dashboard/assistant.js';
import type { AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { vi } from 'vitest';
import type { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import assert from 'node:assert/strict';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import type { createRunJourneyWorld } from './run-journey-world.js';

export type RetentionMode =
  | 'remount' | 'refresh' | 'switch' | 'aborted history' | 'late readback' | 'explicit Retry' | 'refresh before Retry' | 'held quota' | 'late quota'
  | 'actor replacement' | 'direct refresh' | 'direct quota' | 'direct lost response' | 'quota before Retry' | 'held usage' | 'late usage'
  | 'pushed usage' | 'held disabled' | 'late disabled' | 'email replacement' | 'port replacement' | 'wrapped replacement' | 'key replacement'
  | 'unidentified session replacement' | 'unidentified edited draft' | 'held unidentified' | 'late unidentified' | 'unidentified replacement'
  | 'unidentified aborted history' | 'direct unidentified' | 'crossed usage' | 'text usage Send' | 'file usage before Retry'
  | 'text usage before Retry' | 'disabled before Retry' | 'pushed unidentified text' | 'pushed unidentified removed' | 'pushed unidentified edited'
  | 'pushed unidentified replacement' | 'initial owner missing' | 'late initial owner missing' | 'late unidentified text'
  | 'late unidentified edited text' | 'pushed unidentified before proof' | 'refreshed initial owner missing' | 'late verified text'
  | 'late verified files' | 'late verified removed' | 'late verified partial' | 'late verified added' | 'direct cancel before storage'
  | 'direct repeated refresh lost response' | 'direct failed list lost response' | 'direct switch' | 'direct cancel' | 'direct cancel lost response'
  | 'direct pushed lost response' | 'direct answer text' | 'direct pushed answer text' | 'direct lost answer text' | 'direct switch answer text'
  | 'pushed unidentified partial' | 'pushed unidentified added' | 'mode replacement' | 'direct mode replacement' | 'direct pushed'
  | 'direct pushed unidentified' | 'direct refusal' | 'direct uncertain' | 'disabled during staging' | 'pushed email replacement';

export async function openChat(world: ReturnType<typeof createRunJourneyWorld>) {
  const relay = await world.open(), { client } = relay;
  await client.readProfileSession();
  assert.ok(typeof client.assistantModelPreference === 'function');
  assert.ok(typeof client.assistantHistory === 'function');
  assert.ok(typeof client.assistantConversation === 'function');
  assert.ok(typeof client.assistantHistoryWrite === 'function');
  assert.ok(typeof client.assistantChangeTurn === 'function');
  const { profileId } = await client.assistantModelPreference(), lifetime = new AbortController();
  const reads = {
    assistantHistory: client.assistantHistory.bind(client),
    assistantConversation: client.assistantConversation.bind(client),
    assistantHistoryWrite: client.assistantHistoryWrite.bind(client),
  };
  const history = await createAssistantHistory(reads, sessionStorage, profileId, lifetime.signal);
  const chatId = history.chats.selectedId?.();
  assert.ok(chatId);
  return { reads, relay, client, profileId, lifetime, history, chatId, change: client.assistantChangeTurn.bind(client), conversation: client.assistantConversation.bind(client) };
}

function textScenario(mode: string) {
  const files = ['pushed unidentified removed', 'pushed unidentified partial', 'pushed unidentified added'];
  return mode.startsWith('text usage') || mode.includes('initial owner missing') || mode.endsWith('text') || mode.startsWith('pushed unidentified') && !files.includes(mode);
}
function transport(mode: string) {
  const retry = mode.endsWith('Retry'), direct = retry || mode.startsWith('direct');
  const restricted = mode.includes('quota') || mode.endsWith('disabled'), replaced = mode.endsWith('replacement') || mode.endsWith('aborted history');
  const rejected = mode === 'direct refusal' || mode === 'direct uncertain';
  const spreadsheet = mode.startsWith('late verified') || mode.includes('unidentified') || mode.endsWith('usage') || mode.includes('disabled') || mode === 'wrapped replacement';
  return { retry, direct, restricted, replaced, rejected, spreadsheet };
}

export function scenario(mode: string) {
  const flags = transport(mode), withWorkbook = flags.spreadsheet;
  const initialMissing = mode.includes('initial owner missing'), pushedFinal = mode.startsWith('pushed unidentified'), editedBack = mode === 'pushed unidentified edited' || mode === 'late unidentified edited text';
  const textOnly = textScenario(mode), spreadsheet = !textOnly && withWorkbook, crossed = mode === 'crossed usage' || mode === 'pushed email replacement', unidentified = mode.includes('unidentified');
  const answer = mode.endsWith('answer text'), prompt = answer ? 'include them anyway' : 'Read this note';
  const switching = mode === 'switch' || mode.startsWith('direct switch'), cancelled = switching || mode.startsWith('direct cancel');
  const names = textOnly ? [] : spreadsheet ? ['note.txt', 'sample.csv'] : ['note.txt'];
  const initialKey = ['key replacement', 'mode replacement', 'direct mode replacement'].includes(mode) ? { mode: 'api-key' as const, apiKeyAvailable: true } : undefined;
  return { ...flags, initialMissing, pushedFinal, editedBack, textOnly, spreadsheet, crossed, unidentified, answer, prompt, switching, cancelled, names, initialKey };
}

export function historyGates(mode: string, { reads, conversation, relay }: Awaited<ReturnType<typeof openChat>>, stored: string[], pushed: () => boolean) {
  const releaseRead = Promise.withResolvers<void>();
  let held: Awaited<ReturnType<typeof conversation>> | undefined;
  const heldView = () => relay.waitFor(() => held, 'the stored conversation before publication');
  let failures = 0;

  const early = mode === 'direct cancel before storage', repeated = mode === 'direct repeated refresh lost response';
  const readFailed = Promise.withResolvers<void>(), listFailed = Promise.withResolvers<void>();
  async function readQuery(id: string, signal: AbortSignal | undefined, unavailable: boolean, crossed: boolean) {
    if (unavailable || pushed() || repeated || mode === 'direct failed list lost response') {
      failures++;
      throw new Error('Readback unavailable');
    }
    if (!crossed || !stored.length) return conversation(id, signal);
    const view = await conversation(id, signal);
    held = view;
    await releaseRead.promise;
    return view;
  }
  function gateHistory() {
    if (!mode.startsWith('direct')) return;
    const list = reads.assistantHistory;
    reads.assistantHistory = async signal => {
      if (mode !== 'direct failed list lost response' || !stored.length) return list(signal);
      listFailed.resolve();
      throw new Error('List unavailable');
    };
    reads.assistantConversation = async (id, signal) => {
      if (held || pushed() || early && !stored.length) {
        readFailed.resolve();
        throw new Error('History unavailable');
      }
      if (mode === 'direct failed list lost response' && stored.length) await listFailed.promise;
      const view = await conversation(id, signal);
      if (repeated && stored.length) {
        held = view;
        await releaseRead.promise;
      }
      return view;
    };
  }
  gateHistory();
  return { releaseRead, heldView, early, repeated, readFailed, listFailed, readQuery, failedReads: () => failures };
}

export function traceConversationReads({ reads, chatId }: Awaited<ReturnType<typeof openChat>>, queries: AssistantQueries) {
  const query = vi.spyOn(queries, 'assistantConversation'), history = vi.spyOn(reads, 'assistantConversation');
  function check(queryResults: string[], historyResults: string[]) {
    assert.deepEqual(query.mock.calls.map(([id]) => id), queryResults.map(() => chatId));
    assert.deepEqual(history.mock.calls.map(([id]) => id), historyResults.map(() => chatId));
    assert.deepEqual(query.mock.settledResults.map(result => result.type), queryResults);
    assert.deepEqual(history.mock.settledResults.map(result => result.type), historyResults);
  }
  return {
    beforeRetry: () => check([], ['fulfilled']),
    afterRetry: () => check([], ['fulfilled', 'fulfilled']),
    heldPush: () => check(['incomplete'], []),
    replacement(pushed: boolean, acknowledged: boolean, messageId: string) {
      const expected = pushed ? ['fulfilled'] : [];
      if (acknowledged) expected.push(pushed ? 'rejected' : 'fulfilled');
      check(expected, []);
      if (!acknowledged || pushed) return;
      const result = query.mock.settledResults[0];
      assert.ok(result.type === 'fulfilled');
      assert.equal(query.mock.calls[0][1]?.aborted, false);
      assert.equal(result.value.id, chatId);
      assert.ok(result.value.turnQueue);
      assert.ok(result.value.messages.some(row => row.id === messageId));
    },
  };
}

export function countSubscriptions(session: ReturnType<typeof createHubAssistantSession>) {
  let subscriptions = 0;
  const subscribe = session.conversationPort.subscribe.bind(session.conversationPort);
  vi.spyOn(session.conversationPort, 'subscribe').mockImplementation(listener => {
    subscriptions++;
    const stop = subscribe(listener);
    return () => {
      subscriptions--;
      stop();
    };
  });
  return () => subscriptions;
}

export async function verifyConversation({ conversation, chatId }: Awaited<ReturnType<typeof openChat>>, attempts: AssistantM1Request[], stored: string[],
  { prompt, textOnly, rejected, refusal }: { prompt: string; textOnly: boolean; rejected: boolean; refusal: string | undefined }) {
  const [request] = attempts;
  assert.ok(request);
  if (textOnly) assert.equal(request.attachments, undefined);
  else assert.ok(request.attachments?.length === 1);
  assert.deepEqual([request.conversationId, request.message], [chatId, prompt]);
  const view = await conversation(chatId), queued = view.turnQueue?.items ?? [];
  const matching = [...view.messages.filter(row => row.id === request.messageId), ...queued.filter(row => row.messageId === request.messageId)];
  const associations = [...view.messages, ...queued].flatMap(row => row.attachments);
  if (rejected) {
    assert.equal(view.messages.filter(row => row.kind === 'turn').length + queued.length, 0);
    assert.equal(refusal, 'ASSISTANT_CONVERSATION_STALE');
    assert.deepEqual([stored, matching, associations], [[], [], []]);
    return;
  }
  assert.deepEqual(stored, [request.messageId]);
  const expected = textOnly ? [] : [{ id: request.attachments?.[0], name: 'note.txt' }];
  const turns = view.messages.filter(row => row.kind === 'turn').map(row => [row.id, replyText(row.payload.parts)]);
  assert.deepEqual([...turns, ...queued.map(row => [row.messageId, row.message])], [[request.messageId, prompt]]);
  assert.deepEqual(view.messages.flatMap(row => row.attachments), queued.length ? [] : expected);
  assert.deepEqual(associations, expected);
  assert.deepEqual(matching.map(row => row.attachments), [expected]);
}
