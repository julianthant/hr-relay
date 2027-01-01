// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { splitProposal } from '../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { SentMessage } from '../../../../src/dashboard/surfaces/shell/assistant-thread.js';
import type { AssistantM1ConversationWire } from '../../../../src/models/dashboard/assistant.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

vi.mock('../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js', async load => {
  const module = await load<typeof import('../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js')>();
  return { ...module, splitProposal: vi.fn(module.splitProposal) };
});
vi.mock('../../../../src/dashboard/surfaces/shell/assistant-thread.js', async load => {
  const module = await load<typeof import('../../../../src/dashboard/surfaces/shell/assistant-thread.js')>();
  return { ...module, SentMessage: vi.fn(module.SentMessage) };
});

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const usage = { state: 'measured', callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;
const said = (text: string) => [{ kind: 'text' as const, runs: [{ kind: 'plain' as const, text }] }];
const chainId = randomUUID();
let server: ReturnType<typeof assistantHistoryServer>;
let root: Root;
let host: HTMLElement;
let chatId: string;
let chain: AssistantM1ConversationWire['chain'];
let panelRenders = 0;
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const progress = (text: string) => { chain = { id: chainId, state: 'running', parts: said(text) }; };

function ask(text: string) {
  const now = server.now(), revision = server.repository.conversation(chatId, now)?.revision ?? assert.fail();
  const attempt = server.repository.accept({ conversationId: chatId, expectedRevision: revision, messageId: randomUUID(), text, modelText: text,
    subjectRef: null, attachments: [], proposalAnswer: null, now });
  assert.ok(attempt.state === 'accepted');
  return attempt;
}

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  server = assistantHistoryServer();
  chatId = randomUUID();
  await server.client.assistantHistoryWrite({ operation: 'create', conversationId: chatId, title: 'Chat' });
  for (const name of ['First', 'Second', 'Third']) {
    const reply = { id: randomUUID(), kind: 'answer' as const, parts: said(`${name} answer`), modelText: name };
    server.repository.settle(ask(`${name} question`), { delivery: 'answered', usage, reply }, server.now());
  }
  ask('Running question');
  progress('Step one');
  const client = resultClient({
    ...server.client,
    async assistantConversation(id: string) {
      return { ...await server.client.assistantConversation(id), chain, turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantChangeTurn(): Promise<never> { throw new Error('unexpected queue change'); },
    async assistantRespond(): Promise<ScriptedReply> { throw new Error('unexpected direct send'); },
  });
  const history = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const conversationPort = { initial: () => ({ id: chatId, title: 'Chat', files: [] }) };
  function Harness() {
    panelRenders += 1;
    const served = useAssistantController(client, server.profileId, { history, chatId, shellMounted: false });
    return createElement(AssistantPanel, { conversationPort, served: { ...served, canCompose: true } });
  }
  vi.useFakeTimers();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(Harness))));
  await pass(2_000);
  vi.mocked(splitProposal).mockClear();
  vi.mocked(SentMessage).mockClear();
  panelRenders = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  server.close();
});

it('renders only the running answer again while it grows', async () => {
  const log = host.querySelector('[role="log"]');
  assert.match(log?.textContent ?? '', /First answer.*Third answer.*Step one/u);
  progress('Step two');
  await pass(2_000);
  assert.match(log?.textContent ?? '', /First answer.*Third answer.*Step two/u);
  expect(vi.mocked(splitProposal).mock.calls.map(([parts]) => parts)).toEqual([said('Step two')]);
  expect(vi.mocked(SentMessage).mock.calls).toHaveLength(0);
});

it('renders only the input while the operator types, and keeps the draft', async () => {
  const field = host.querySelector('textarea');
  assert.ok(field);
  for (const text of ['N', 'Ne', 'Next']) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  assert.equal(field.value, 'Next');
  expect(panelRenders).toBe(0);
  expect(vi.mocked(splitProposal).mock.calls).toHaveLength(0);
  expect(server.repository.conversation(chatId, server.now())?.draft).toBe('Next');
});
