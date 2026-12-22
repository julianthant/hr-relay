// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import type { AssistantM1Request } from '../../../../src/models/dashboard/assistant.js';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { createAssistantController, useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { originFor, originLabel, type AssistantView } from '../../../../src/dashboard/surfaces/assistant/assistant-origin-model.js';
import { ChatGptAccountContext, createPreviewChatGptAccountPort } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('formats origin labels only when the screen or selected run differs and hides them when unknown', () => {
  const logsRunA = originFor('run-logs', 'run_alpha_1', 'PL00000001');
  const logsRunARev2 = originFor('run-logs', 'run_alpha_2', 'PL00000001');
  const logsRunB = originFor('run-logs', 'run_beta_1', 'PL00000002');
  const queueNone = originFor('queue', undefined, undefined);
  assert.equal(originLabel(logsRunA, logsRunA), undefined);
  assert.equal(originLabel(logsRunA, logsRunARev2), undefined, 'rowRevision bump on the same run is not a different run');
  assert.equal(originLabel(logsRunA, logsRunB), 'Asked from Logs · PL00000001');
  assert.equal(originLabel(logsRunA, queueNone), 'Asked from Logs · PL00000001');
  assert.equal(originLabel(originFor('run-checks', undefined, undefined), queueNone), 'Asked from Run checks');
  assert.equal(originLabel(originFor('run-logs', undefined, undefined), queueNone), 'Asked from Logs');
  assert.equal(originLabel(undefined, logsRunB), undefined, 'reloaded message with unknown origin makes no screen claim');
});

it('keeps direct turns running and failed turns retryable across screen and selected-run changes without sending runLabel', async () => {
  const requests: AssistantM1Request[] = [];
  const firstReply = Promise.withResolvers<ScriptedReply>();
  let signal: AbortSignal | undefined;
  let calls = 0;
  const c = createAssistantController(resultClient({
    async assistantRespond(request, abort) {
      requests.push(request);
      calls += 1;
      signal = abort;
      if (calls === 1) return firstReply.promise;
      if (calls === 2) throw new Error('synthetic drop');
      return { state: 'answered', text: 'Retried answer' };
    },
  }), { authority: 'a', view: 'run-logs', subjectRef: 'run_alpha_1', runLabel: 'PL00000001' });

  c.action({ type: 'edit', value: 'Why did this stop?' });
  c.action({ type: 'send' });
  c.bind({ authority: 'a', view: 'run-logs', subjectRef: 'run_beta_1', runLabel: 'PL00000002' });
  c.bind({ authority: 'a', view: 'queue', subjectRef: undefined, runLabel: undefined });
  assert.equal(signal?.aborted, false, 'screen and selected-run changes never abort an active direct turn');
  assert.equal(c.snapshot().turn.state, 'waiting');

  firstReply.resolve({ state: 'answered', text: 'Stopped at verification.' });
  await vi.waitFor(() => assert.equal(c.snapshot().turn.state, 'idle'));
  assert.equal(c.snapshot().messages[0]?.origin?.view, 'run-logs');
  assert.equal(c.snapshot().messages[0]?.origin?.runLabel, 'PL00000001');
  assert.equal(c.snapshot().messages[1]?.origin?.view, 'run-logs');
  assert.equal(c.snapshot().messages[1]?.origin?.runLabel, 'PL00000001');
  const first = requests[0];
  assert.ok(first);
  assert.equal('runLabel' in first, false);

  c.action({ type: 'edit', value: 'Try again later' });
  c.action({ type: 'send' });
  await vi.waitFor(() => assert.equal(c.snapshot().turn.state, 'failed'));
  c.bind({ authority: 'a', view: 'analytics', subjectRef: 'run_gamma_3', runLabel: 'PL00000003' });
  assert.equal(c.snapshot().turn.state, 'failed', 'failed direct turn stays retryable after screen and run changes');
  c.action({ type: 'retry' });
  await vi.waitFor(() => assert.equal(c.snapshot().turn.state, 'idle'));
  assert.equal(requests[2]?.messageId, requests[1]?.messageId);
  assert.equal(requests[2]?.screen, 'queue');
  assert.equal(requests[2]?.subjectRef, undefined);
  c.retire();
});

it('labels a question asked from a view outside the wire screens and never sends that view', async () => {
  const requests: AssistantM1Request[] = [];
  const cases = [
    { from: 'records', to: 'run-logs', subjectRef: 'run_alpha_1', label: 'Asked from Records' },
    { from: 'intake', to: 'queue', subjectRef: undefined, label: 'Asked from Intake' },
    { from: 'run-dialog', to: 'queue', subjectRef: 'run_alpha_1', label: 'Asked from the Run dialog' },
    { from: 'invalid-day', to: 'queue', subjectRef: undefined, label: 'Asked from another view' },
    { from: 'unavailable-run', to: 'invalid-day', subjectRef: undefined, label: 'Asked from another view' },
  ] as const;
  for (const { from, to, subjectRef, label } of cases) {
    const c = createAssistantController(resultClient({
      async assistantRespond(request) {
        requests.push(request);
        return { state: 'answered', text: 'Synthetic answer' };
      },
    }), { authority: 'a', view: from, subjectRef });
    c.action({ type: 'edit', value: 'Is this right?' });
    c.action({ type: 'send' });
    c.bind({ authority: 'a', view: to, subjectRef });
    await vi.waitFor(() => assert.equal(c.snapshot().turn.state, 'idle'));
    const labels = c.snapshot().messages.map(message => originLabel(message.origin, originFor(to, subjectRef)));
    assert.deepEqual(labels, [label, label]);
    assert.equal(originLabel(c.snapshot().messages[0]?.origin, originFor(from, subjectRef)), undefined);
    c.retire();
  }
  assert.equal(requests.length, cases.length);
  for (const request of requests) assert.deepEqual(Object.keys(request).filter(key => ['screen', 'view', 'origin', 'runLabel'].includes(key)), []);
});

it('shows local origin labels on question and answer only when the current screen or run differs, and never on reloaded messages', async () => {
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  const preview = createPreviewChatGptAccountPort();
  await preview.signIn({ usePlan: true });
  const account = { ...preview, mode: 'live' as const };
  const client = resultClient({ async assistantRespond() { return { state: 'answered', text: 'Open Logs decision.' }; } });
  const producer = { initial: () => ({ id: 'chat', title: 'New chat', files: [] }) };
  let served!: ReturnType<typeof useAssistantController>;

  function Harness({ view, subjectRef, runLabel }: { view?: AssistantView; subjectRef?: string; runLabel?: string }) {
    served = useAssistantController(client, 'current', { shellMounted: false, view, subjectRef, runLabel });
    return createElement(AssistantPanel, { conversationPort: producer, served });
  }

  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const render = (props: { view?: AssistantView; subjectRef?: string; runLabel?: string }) => act(async () => {
    root?.render(createElement(ChatGptAccountContext.Provider, { value: account,
      children: createElement(TooltipProvider, { children: createElement(Harness, props) }) }));
  });

  await render({ view: 'run-logs', subjectRef: 'run_alpha_1', runLabel: 'PL00000001' });
  await act(async () => {
    served.onAction({ type: 'edit', value: 'Check again' });
    served.onAction({ type: 'send' });
  });
  await vi.waitFor(() => assert.equal(served.state.messages.length, 2));
  assert.equal(host.querySelectorAll('[data-assistant-origin]').length, 0, 'no label while on the same screen and run');

  await render({ view: 'run-logs', subjectRef: 'run_beta_1', runLabel: 'PL00000002' });
  const labels = [...host.querySelectorAll('[data-assistant-origin]')].map(node => node.textContent);
  assert.deepEqual(labels, ['Asked from Logs · PL00000001', 'Asked from Logs · PL00000001']);

  await render({ view: 'run-logs', subjectRef: 'run_alpha_2', runLabel: 'PL00000001' });
  assert.equal(host.querySelectorAll('[data-assistant-origin]').length, 0);
});
