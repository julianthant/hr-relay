// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { it, vi } from 'vitest';
import { createDashboardClient } from '../../../../src/dashboard/client/index.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import {
  ChatGptAccountContext, createServedChatGptAccountPort, type ChatGptAccountPort, type ChatGptAccountSnapshot,
} from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import type { AssistantAccessView } from '../../../../src/models/dashboard/chatgpt-account.js';
import { ERROR_CATALOG } from '../../../../src/models/failures/error-catalog.js';
import { assistantConnectedAccount } from '../../../support/fixtures/dashboard/assistant-connected-account.js';
import { chatGptStatusFixture } from '../../../support/helpers/chatgpt-status-fixture.js';
import { resultClient } from '../../../support/helpers/dashboard/assistant-served-client.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

it.each(['send', 'retry'] as const)('refuses retained %s after authentication fails and accepts the selected API key', async type => {
  let snapshot: ChatGptAccountSnapshot = assistantConnectedAccount.getSnapshot();
  let choice: AssistantAccessView = { mode: 'subscription', apiKeyAvailable: false };
  let requests = 0;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  const port: ChatGptAccountPort = { ...assistantConnectedAccount, getSnapshot: () => snapshot,
    getAssistantAccountBinding: assistantConnectedAccount.getSnapshot, getAssistantAccess: () => choice,
    getChecking: () => choice.mode === 'api-key', subscribe: listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  const client = resultClient({ async assistantRespond() {
    requests++;
    if (type === 'retry' && requests === 1) throw new Error('Synthetic first reply failure');
    return { state: 'answered', text: 'Synthetic answer' };
  } });
  let current!: ReturnType<typeof useAssistantController>;
  function Harness() {
    current = useAssistantController(client, 'profile', { shellMounted: false });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: port }, createElement(Harness))));
    const retained = current.onAction;
    await act(async () => { retained({ type: 'edit', value: 'Held draft' }); });
    if (type === 'retry') await act(async () => { retained({ type: 'send' }); });
    const before = Number(type === 'retry');
    assert.equal(requests, before);
    assert.equal(current.state.turn.state, type === 'retry' ? 'failed' : 'idle');

    await act(async () => {
      snapshot = { state: 'unavailable', code: 'CHATGPT_AUTH_UNAVAILABLE', message: ERROR_CATALOG.CHATGPT_AUTH_UNAVAILABLE.text };
      retained({ type });
      notify();
    });
    assert.equal(current.canCompose, false);
    await act(async () => { current.onAction({ type }); });
    assert.equal(requests, before);
    assert.equal(current.state.draft, 'Held draft');

    await act(async () => {
      choice = { mode: 'api-key', apiKeyAvailable: true };
      notify();
    });
    assert.equal(current.canCompose, true);
    await act(async () => { retained({ type }); });
    assert.equal(requests, before);
    await act(async () => { current.onAction({ type: 'send' }); });
    assert.equal(requests, before + 1);
    assert.equal(current.state.messages.at(-1)?.text, 'Synthetic answer');
  } finally { await act(async () => root.unmount()); }
});

it.each(['send', 'retry'] as const)('refuses retained %s at the served deadline before the timer publishes expiry', async type => {
  const expiresAt = '2026-10-12T13:00:00.000Z';
  const deadline = Date.parse(expiresAt);
  let now = deadline - 1000;
  const status = chatGptStatusFixture({ state: 'connected', name: 'Synthetic', email: 'synthetic@example.com', expiresAt, planUsage: 'enabled' });
  const settings = createDashboardClient({ baseUrl: 'http://127.0.0.1', fetchImpl: async url => {
    assert.match(url, /\/api\/v1\/settings\/chatgpt-account(?:\/check)?$/u);
    return Response.json(status);
  } });
  const port = createServedChatGptAccountPort(settings, { nowMs: () => now });
  let requests = 0;
  const client = resultClient({ async assistantRespond() {
    requests++;
    if (type === 'retry' && requests === 1) throw new Error('Synthetic first reply failure');
    return { state: 'answered', text: 'Synthetic answer' };
  } });
  let current!: ReturnType<typeof useAssistantController>;
  function Harness() {
    current = useAssistantController(client, 'profile', { shellMounted: false });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  vi.useFakeTimers();
  try {
    await port.refresh();
    await act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: port }, createElement(Harness))));
    const retained = current.onAction;
    await act(async () => { retained({ type: 'edit', value: 'Held draft' }); });
    if (type === 'retry') await act(async () => { retained({ type: 'send' }); });
    const before = Number(type === 'retry');
    assert.equal(requests, before);
    assert.equal(current.state.turn.state, type === 'retry' ? 'failed' : 'idle');
    assert.equal(current.canCompose, true);

    await act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: port }, createElement(Harness))));
    assert.equal(current.state.draft, 'Held draft');
    now = deadline;
    assert.equal(port.getSnapshot().state, 'connected');
    await act(async () => { retained({ type }); });
    assert.equal(port.getSnapshot().state, 'connected');
    assert.equal(requests, before);
    assert.equal(current.state.draft, 'Held draft');
  } finally {
    await act(async () => root.unmount());
    port.dispose();
    vi.useRealTimers();
  }
});
