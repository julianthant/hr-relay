// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, type AssistantTurnOperation } from '../../../../src/models/dashboard/assistant.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
let server: ReturnType<typeof assistantHistoryServer>;
let root: Root;
let current: ReturnType<typeof useAssistantController>;
let reads = 0;
let visibility: DocumentVisibilityState = 'visible';
let render: (panelOpen: boolean) => Promise<void>;
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function show(next: DocumentVisibilityState): Promise<void> {
  visibility = next;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
}
async function readsDuring(ms: number): Promise<number> {
  const before = reads;
  await pass(ms);
  return reads - before;
}

beforeEach(async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  visibility = 'visible';
  server = assistantHistoryServer();
  const client = resultClient({
    ...server.client,
    async assistantConversation(id: string) {
      reads += 1;
      return { ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantChangeTurn(operation: AssistantTurnOperation) {
      assert.ok(operation.operation === 'enqueue');
      server.repository.changeQueue(operation, server.now(), { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT });
      return { state: 'updated' as const };
    },
    async assistantRespond(): Promise<ScriptedReply> { throw new Error('unexpected direct send'); },
  });
  const history = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const chatId = history.chats.selectedId?.();
  if (chatId === undefined) throw new Error('missing chat');
  function Harness({ panelOpen }: { panelOpen: boolean }) {
    current = useAssistantController(client, server.profileId, { history, chatId, panelOpen, shellMounted: false });
    return null;
  }
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
  render = panelOpen => act(async () => root.render(createElement(Harness, { panelOpen })));
  reads = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  server.close();
});

it('does not read an idle chat while the panel is closed and reads it at once when the panel opens', async () => {
  await render(false);
  expect(await readsDuring(10_000)).toBe(0);
  await render(true);
  expect(reads).toBe(1);
  expect(await readsDuring(10_000)).toBe(0);
  await render(false);
  expect(await readsDuring(10_000)).toBe(0);
});

it('does not read an idle chat while the window is hidden and reads it at once on return', async () => {
  await render(true);
  await show('hidden');
  expect(await readsDuring(10_000)).toBe(0);
  const before = reads;
  await show('visible');
  expect(reads - before).toBe(1);
  expect(await readsDuring(10_000)).toBe(0);
});

it('reads a waiting reply every two seconds with the panel closed, not while hidden, and once on return', async () => {
  await render(true);
  await act(async () => { await current.queue?.enqueue('Check this', 'ask', []); });
  await render(false);
  expect(current.state.turnQueue?.items).toHaveLength(1);
  expect(await readsDuring(8_000)).toBe(4);
  await show('hidden');
  expect(await readsDuring(8_000)).toBe(0);
  const before = reads;
  await show('visible');
  expect(reads - before).toBe(1);
});

it('stops reading and listening after it unmounts', async () => {
  await render(true);
  await act(async () => root.unmount());
  const before = reads;
  await show('visible');
  await pass(10_000);
  expect(reads).toBe(before);
});
