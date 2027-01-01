// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DashboardCommandBinding } from '../../../../src/dashboard/app/dashboard-app-model.js';
import { createRowStore } from '../../../../src/dashboard/client/index.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, ASSISTANT_MODEL_COMMAND, type AssistantTurnOperation } from '../../../../src/models/dashboard/assistant.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';
import { commandBindingFixture } from '../../../support/helpers/dashboard/run-wiring-logs-harness.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
let server: ReturnType<typeof assistantHistoryServer>;
let root: Root;
let current: ReturnType<typeof useAssistantController>;
let chatId: string;
let reads = 0;
let listReads = 0;
let steerId: string | undefined;
let preference: PromiseWithResolvers<never>;
let visibility: DocumentVisibilityState = 'visible';
let render: (panelOpen: boolean, commands?: DashboardCommandBinding) => Promise<void>;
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

function servedRows() {
  const rows = createRowStore();
  const { binding } = commandBindingFixture();
  const commands: DashboardCommandBinding = { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, rows } } };
  const serverId = randomUUID();
  const report = (change: number) => act(async () => {
    rows.apply([{ model: 'assistant', key: 'chats', value: { state: 'available', value: { serverId, change, chats: [{ id: chatId, change }] } } }]);
  });
  return { commands, report };
}

beforeEach(async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  visibility = 'visible';
  server = assistantHistoryServer();
  preference = Promise.withResolvers<never>();
  const client = resultClient({
    ...server.client,
    assistantModelPreference: () => preference.promise,
    async assistantHistory() {
      listReads += 1;
      return server.client.assistantHistory();
    },
    async assistantConversation(id: string) {
      reads += 1;
      const turnQueue = server.repository.queueView(id, server.now());
      return { ...await server.client.assistantConversation(id), turnQueue: turnQueue && steerId ? { ...turnQueue, steerId } : turnQueue };
    },
    async assistantChangeTurn(operation: AssistantTurnOperation) {
      if (operation.operation === 'steer') {
        assert.equal(operation.conversationId, chatId);
        steerId = operation.messageId;
        return { state: 'updated' as const };
      }
      assert.ok(operation.operation === 'enqueue');
      server.repository.changeQueue(operation, server.now(), { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT });
      return { state: 'updated' as const };
    },
    async assistantRespond(): Promise<ScriptedReply> { throw new Error('unexpected direct send'); },
  });
  const history = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const selected = history.chats.selectedId?.();
  if (selected === undefined) throw new Error('missing chat');
  chatId = selected;
  function Harness({ panelOpen, commands }: { panelOpen: boolean; commands?: DashboardCommandBinding }) {
    current = useAssistantController(client, server.profileId, { history, chatId, panelOpen, commands, shellMounted: false });
    return null;
  }
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
  render = (panelOpen, commands) => act(async () => root.render(createElement(Harness, { panelOpen, commands })));
  reads = 0;
  listReads = 0;
  steerId = undefined;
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
  expect(await readsDuring(4_000)).toBe(0);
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
  expect(await readsDuring(4_000)).toBe(0);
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

it('shows the Send now mark of a waiting message when nothing else in the chat changed', async () => {
  await render(true);
  await act(async () => { await current.queue?.enqueue('Check this', 'ask', []); });
  await pass(2_000);
  steerId = current.state.turnQueue?.items[0]?.messageId;
  assert.ok(steerId);
  await pass(4_000);
  expect(current.state.turnQueue?.steerId).toBe(steerId);
});

it('stops reading and listening after it unmounts', async () => {
  await render(true);
  await act(async () => root.unmount());
  const before = reads;
  await show('visible');
  await pass(10_000);
  expect(reads).toBe(before);
});

it('reads the open chat and the list once for a served change while the panel is closed', async () => {
  const { commands, report } = servedRows();
  await render(false, commands);
  expect(await readsDuring(10_000)).toBe(0);
  expect(listReads).toBe(0);
  await report(1);
  expect(reads).toBe(1);
  expect(listReads).toBe(1);
  expect(await readsDuring(10_000)).toBe(0);
  expect(listReads).toBe(1);
});

it('reads a change again until it is shown when it arrives during a model command of unknown outcome', async () => {
  const { commands, report } = servedRows();
  await render(false, commands);
  await act(async () => {
    current.onAction({ type: 'edit', value: ASSISTANT_MODEL_COMMAND });
    current.onAction({ type: 'send' });
  });
  const stored = server.repository.conversation(chatId, server.now());
  assert.ok(stored);
  server.repository.apply({ operation: 'local', conversationId: chatId, expectedRevision: stored.revision, messageId: randomUUID(), text: 'Stored elsewhere' }, server.now());
  const shown = () => current.state.messages.some(({ text }) => text === 'Stored elsewhere');
  await report(1);
  expect(reads).toBe(1);
  expect(await readsDuring(4_000)).toBe(2);
  expect(shown()).toBe(false);
  await show('hidden');
  expect(await readsDuring(4_000)).toBe(0);
  const before = reads;
  await show('visible');
  expect(reads - before).toBe(1);
  expect(shown()).toBe(false);
  await act(async () => { preference.reject(new Error('synthetic lost response')); });
  await pass(2_000);
  expect(shown()).toBe(true);
  expect(await readsDuring(10_000)).toBe(0);
  const idle = vi.spyOn(server.client, 'assistantConversation').mockRejectedValueOnce(new Error('offline'));
  await report(2);
  expect(idle).toHaveBeenCalledTimes(1);
  expect(await readsDuring(4_000)).toBe(0);
  expect(shown()).toBe(true);
});

it('reads back the selected message after steering', async () => {
  await render(true);
  await act(async () => { await current.queue?.enqueue('Check this', 'ask', []); });
  const id = current.state.turnQueue?.items[0]?.messageId;
  assert.ok(id);
  await act(async () => { await current.queue?.steerQueued(id); });
  expect(current.state.turnQueue?.steerId).toBe(id);
});
