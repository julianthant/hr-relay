// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import type { AssistantMessage } from '../../../../src/dashboard/surfaces/assistant/assistant-model.js';
import type { ComposerDraft, ComposerDraftPort } from '../../../../src/dashboard/surfaces/shell/composer-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { ASSISTANT_MODEL_COMMAND } from '../../../../src/models/dashboard/assistant.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const LOCAL_REPLY: AssistantMessage = { id: 'assistant-1', role: 'assistant', text: 'Model saved.' };
const STORED_REPLY: AssistantMessage = { id: 'stored-reply', role: 'assistant', text: 'Model saved.' };
const conversationPort = { initial: () => ({ id: 'chat', title: 'New chat', files: [] }) };
const client = resultClient({ async assistantRespond(): Promise<ScriptedReply> { throw new Error('unexpected direct send'); } });
const unexpected = async () => { throw new Error('unexpected queue change'); };
let root: Root | undefined;

beforeEach(() => { vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver); });
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function mountPanel(initialText: string, enqueue: () => Promise<void>, draft?: ComposerDraftPort) {
  function Harness({ messages }: { messages: readonly AssistantMessage[] }) {
    const served = useAssistantController(client, 'profile', { shellMounted: false });
    return createElement(AssistantPanel, { conversationPort, initialText, draft, served: {
      ...served, canCompose: true, onAction() {}, state: { ...served.state, messages },
      queue: { displayedRevision: () => 0, enqueue, editQueued: unexpected, removeQueued: unexpected, stopTurn: unexpected },
    } });
  }
  const host = document.body.appendChild(document.createElement('div'));
  const mounted = createRoot(host);
  root = mounted;
  const show = (messages: readonly AssistantMessage[]) => act(async () => {
    mounted.render(createElement(TooltipProvider, null, createElement(Harness, { messages })));
  });
  await show([LOCAL_REPLY]);
  const send = () => act(async () => {
    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]');
    assert.ok(submit);
    assert.equal(submit.disabled, false);
    submit.click();
  });
  return { host, show, send, text: () => host.querySelector('textarea')?.value };
}

it.each(['while the send is pending', 'after the send is refused'])('keeps a queued draft when a stored reply replaces the local one %s', async order => {
  const gate = Promise.withResolvers<void>();
  const enqueue = vi.fn(() => gate.promise);
  const panel = await mountPanel('Check again', enqueue);
  const refuse = () => act(async () => { gate.reject(new Error('Synthetic refusal')); });
  await panel.send();
  assert.equal(enqueue.mock.calls.length, 1);
  if (order === 'after the send is refused') await refuse();
  await panel.show([STORED_REPLY]);
  if (order === 'while the send is pending') await refuse();
  assert.equal(panel.text(), 'Check again');
  assert.match(panel.host.textContent ?? '', /Synthetic refusal/u);
});

it('clears a setup command when its local reply arrives beside a served queue', async () => {
  const panel = await mountPanel(ASSISTANT_MODEL_COMMAND, unexpected);
  await panel.send();
  assert.equal(panel.text(), ASSISTANT_MODEL_COMMAND);
  await panel.show([LOCAL_REPLY, { ...LOCAL_REPLY, id: 'assistant-2' }]);
  assert.equal(panel.text(), '');
});

it('clears the retained draft when a queued send succeeds after unmount', async () => {
  const gate = Promise.withResolvers<void>();
  let retained: ComposerDraft = { text: 'Check again', files: [] };
  const draft = { read: () => retained, retain: (next: ComposerDraft) => { retained = next; } };
  const enqueue = vi.fn(() => gate.promise);
  const panel = await mountPanel('Check again', enqueue, draft);
  await panel.send();
  await act(async () => root?.unmount());
  root = undefined;
  await act(async () => gate.resolve());
  const remounted = await mountPanel('Check again', enqueue, draft);
  assert.equal(remounted.text(), '');
  assert.equal(enqueue.mock.calls.length, 1);
});
