// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { createDashboardClient } from '../../../../src/dashboard/client/index.js';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import type { AssistantMessage } from '../../../../src/dashboard/surfaces/assistant/assistant-model.js';
import { AssistantTurnDeliveryUnknown } from '../../../../src/dashboard/surfaces/assistant/assistant-turn-queue-model.js';
import type { ComposerDraftPort } from '../../../../src/dashboard/surfaces/shell/composer-model.js';
import { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { CatalogedError } from '../../../../src/models/failures/cataloged-error.js';
import { ASSISTANT_DEFAULT_MODEL, ASSISTANT_DEFAULT_EFFORT, ASSISTANT_MODEL_COMMAND, AssistantModelPreferenceViewSchema } from '../../../../src/models/dashboard/assistant.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const LOCAL_REPLY: AssistantMessage = { id: 'assistant-1', role: 'assistant', text: 'Model saved.' };
const STORED_REPLY: AssistantMessage = { id: 'stored-reply', role: 'assistant', text: 'Model saved.' };
const conversationPort = { initial: () => ({ id: 'chat', title: 'New chat', files: [] }) };
const item = { messageId: crypto.randomUUID(), message: 'Queued text', attachments: [] };
const unexpected = async () => { throw new Error('unexpected queue change'); };
let root: Root | undefined;

beforeEach(() => { vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver); });
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

type Served = ReturnType<typeof useAssistantController>;
type Queue = NonNullable<Served['queue']>;
type Enqueue = Queue['enqueue'];
type Recovery = Pick<Served, 'stageAttachment'> & Pick<Queue, 'unresolved'> & Pick<ReturnType<typeof createHubAssistantSession>, 'conversationPort'>;

async function mountPanel(initialText: string, enqueue: Enqueue, draft?: ComposerDraftPort, recovery?: Recovery) {
  const toast = vi.fn(() => 'toast');
  const preference = Promise.withResolvers<void>();
  const assistantModelPreference = vi.fn(async () => {
    await preference.promise;
    return AssistantModelPreferenceViewSchema.parse({ profileId: crypto.randomUUID(), epoch: 1, revision: 0,
      preference: { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } });
  });
  const client = resultClient({ assistantModelPreference, async assistantRespond(): Promise<ScriptedReply> { throw new Error('unexpected direct send'); } });
  function Harness({ messages, queued, panelKey }: { messages: readonly AssistantMessage[]; queued: boolean; panelKey: number }) {
    const served = useAssistantController(client, 'profile', { shellMounted: false, toast });
    return createElement(AssistantPanel, { key: panelKey, conversationPort: recovery?.conversationPort ?? conversationPort, initialText, draft,
      onAttachFile: async file => file ? { id: crypto.randomUUID(), name: file.name, status: 'Attached' as const } : null, served: {
      ...served, canCompose: true, state: { ...served.state, messages: [...messages, ...served.state.messages],
        turnQueue: { revision: 1, activeId: null, items: queued ? [item] : [] } },
      stageAttachment: file => recovery ? recovery.stageAttachment(file) : served.stageAttachment(file),
      queue: {
        displayedRevision: () => 0,
        reconcile() {},
        unresolved: () => recovery?.unresolved(),
        enqueue,
        editQueued: unexpected,
        steerQueued: unexpected,
        removeQueued: unexpected,
        stopTurn: unexpected,
      },
    } });
  }
  const host = document.body.appendChild(document.createElement('div'));
  const mounted = createRoot(host);
  root = mounted;
  const show = (messages: readonly AssistantMessage[], queued = false, panelKey = 0) => act(async () => {
    mounted.render(createElement(TooltipProvider, null, createElement(Harness, { messages, queued, panelKey })));
  });
  await show([]);
  const send = () => act(async () => {
    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]');
    assert.ok(submit);
    assert.equal(submit.disabled, false);
    submit.click();
  });
  const edit = (text: string) => act(async () => {
    const textarea = host.querySelector('textarea');
    assert.ok(textarea);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const reply = async () => {
    assert.equal(assistantModelPreference.mock.calls.length, 1);
    await act(async () => preference.resolve());
    assert.match(host.querySelector('[role="log"]')?.textContent ?? '', /Assistant model:/u);
  };
  return { host, toast, show, send, edit, reply, text: () => host.querySelector('textarea')?.value };
}

it.each(['while the send is pending', 'after the send is refused'])('keeps a queued draft when a stored reply replaces the local one %s', async order => {
  const gate = Promise.withResolvers<void>();
  const enqueue = vi.fn(() => gate.promise);
  const panel = await mountPanel('Check again', enqueue);
  await panel.show([LOCAL_REPLY]);
  const refuse = () => act(async () => { gate.reject(new Error('Synthetic refusal')); });
  await panel.send();
  assert.equal(enqueue.mock.calls.length, 1);
  if (order === 'after the send is refused') await refuse();
  await panel.show([STORED_REPLY]);
  if (order === 'while the send is pending') await refuse();
  assert.equal(panel.text(), 'Check again');
  assert.deepEqual(panel.toast.mock.calls, [[{ tone: 'warning', title: 'Message not sent' }]]);
});

it('clears a setup command when its local reply arrives beside a served queue', async () => {
  const panel = await mountPanel(ASSISTANT_MODEL_COMMAND, unexpected);
  await panel.send();
  assert.equal(panel.text(), ASSISTANT_MODEL_COMMAND);
  await panel.reply();
  assert.equal(panel.text(), '');
});

function sessionDraft() {
  const adapter = createSpreadsheetWiringAdapter(createDashboardClient({ baseUrl: 'http://localhost', fetchImpl: () => { throw Error('Unused'); } }));
  const { draft, conversationPort } = createHubAssistantSession('chat', adapter);
  const other = createHubAssistantSession('other', adapter).draft;
  draft.retain({ text: 'Check again', files: [] });
  other.retain({ text: 'Other draft', files: [] });
  return { draft, other, conversationPort };
}

async function unmountPanel() {
  await act(async () => root?.unmount());
  root = undefined;
}

it('clears the retained draft when a queued send succeeds after unmount', async () => {
  const gate = Promise.withResolvers<void>();
  const { draft, other } = sessionDraft();
  const enqueue = vi.fn(() => gate.promise);
  const panel = await mountPanel('Check again', enqueue, draft);
  await panel.send();
  await unmountPanel();
  await act(async () => gate.resolve());
  const remounted = await mountPanel('Check again', enqueue, draft);
  assert.equal(remounted.text(), '');
  assert.equal(other.read().text, 'Other draft');
  assert.equal(enqueue.mock.calls.length, 1);
});

it('settles a missing file receipt when the chat closes during the check', async () => {
  const { draft, conversationPort } = sessionDraft();
  const source = new File(['%PDF-1.4'], 'report.pdf');
  const message = 'Check again';
  draft.retain({ text: message, files: [{ id: 'report', name: source.name, status: 'Attached', stage: { state: 'ready', source } }] });
  const id = crypto.randomUUID();
  const stageAttachment = vi.fn<Served['stageAttachment']>(async () => ({ state: 'staged',
    attachment: { id, name: source.name, mediaType: 'application/pdf', byteLength: source.size, expiresAt: '2099-01-01T00:00:00.000Z' } }));
  const unresolved = vi.fn<Queue['unresolved']>().mockReturnValue(undefined);
  const gate = Promise.withResolvers<void>();
  const enqueue = vi.fn<Enqueue>().mockRejectedValueOnce(new AssistantTurnDeliveryUnknown()).mockReturnValueOnce(gate.promise);
  const panel = await mountPanel('', enqueue, draft, { stageAttachment, unresolved, conversationPort });
  await panel.send();
  assert.equal(enqueue.mock.calls.length, 1);
  assert.equal(panel.text(), message);
  unresolved.mockReturnValue({ key: JSON.stringify([message, [id], [], undefined]), operation: {
    operation: 'enqueue', expectedQueueRevision: 1, request: { conversationId: crypto.randomUUID(), messageId: crypto.randomUUID(),
      expectedRevision: 1, message, attachments: [id] },
  } });
  vi.spyOn(source, 'arrayBuffer').mockRejectedValue(new DOMException('Unavailable', 'NotFoundError'));
  await panel.send();
  assert.equal(enqueue.mock.calls.length, 2);
  assert.equal(enqueue.mock.calls[1]?.[3]?.receiptOnly, true);
  assert.deepEqual(enqueue.mock.calls[1]?.[2], [id]);
  await unmountPanel();
  await act(async () => {
    gate.reject(new CatalogedError('ASSISTANT_EARLIER_MESSAGE_RECEIVED', { disposition: 'refused', retryable: true, wireText: 'catalog' }));
  });
  assert.equal(stageAttachment.mock.calls.length, 1);
  assert.equal(enqueue.mock.calls.length, 2);
  assert.deepEqual(panel.toast.mock.calls, []);
  assert.deepEqual(draft.read(), { text: '', files: [] });
  assert.deepEqual(conversationPort.initial().files, []);
});

it('clears the retained draft of a closed chat when its unclear message turns out to be received', async () => {
  const { draft, other } = sessionDraft();
  const enqueue = vi.fn<Enqueue>(async () => { throw new AssistantTurnDeliveryUnknown(); });
  const panel = await mountPanel('Check again', enqueue, draft);
  await panel.send();
  assert.equal(panel.text(), 'Check again');
  await unmountPanel();
  assert.equal(draft.read().text, 'Check again');
  const context = enqueue.mock.calls[0]?.[3] ?? assert.fail();
  await act(async () => context.onReceived?.());
  assert.equal(draft.read().text, '');
  assert.equal(other.read().text, 'Other draft');
  const reopened = await mountPanel('', enqueue, draft);
  assert.equal(reopened.text(), '');
  assert.equal(enqueue.mock.calls.length, 1);
});

it('clears the reopened composer when its queued send succeeds', async () => {
  const gate = Promise.withResolvers<void>();
  const { draft, other } = sessionDraft();
  const panel = await mountPanel('Check again', () => gate.promise, draft);
  await panel.send();
  await unmountPanel();
  const reopened = await mountPanel('Check again', unexpected, draft);
  assert.equal(reopened.text(), 'Check again');
  await act(async () => gate.resolve());
  assert.equal(reopened.text(), '');
  assert.equal(draft.read().text, '');
  assert.equal(other.read().text, 'Other draft');
});

it('keeps the reopened draft edited back to the sent text after success', async () => {
  const gate = Promise.withResolvers<void>();
  const { draft } = sessionDraft();
  const panel = await mountPanel('Check again', () => gate.promise, draft);
  await panel.send();
  await unmountPanel();
  const reopened = await mountPanel('Check again', unexpected, draft);
  await reopened.edit('Next question');
  await reopened.edit('Check again');
  await act(async () => gate.resolve());
  assert.equal(reopened.text(), 'Check again');
  assert.equal(draft.read().text, 'Check again');
});

it('keeps a mounted draft edited back to the sent text in the saved draft', async () => {
  const gate = Promise.withResolvers<void>();
  const { draft } = sessionDraft();
  const panel = await mountPanel('Check again', () => gate.promise, draft);
  await panel.send();
  await panel.edit('Next question');
  await panel.edit('Check again');
  await act(async () => gate.resolve());
  assert.equal(panel.text(), 'Check again');
  assert.equal(draft.read().text, 'Check again');
  await unmountPanel();
  const reopened = await mountPanel('Check again', unexpected, draft);
  assert.equal(reopened.text(), 'Check again');
});

it.each(['Synthetic refusal', 'Delivery unknown'])('keeps a reopened draft when send fails: %s', async message => {
  const gate = Promise.withResolvers<void>();
  const { draft } = sessionDraft();
  const panel = await mountPanel('Check again', () => gate.promise, draft);
  await panel.send();
  await unmountPanel();
  const reopened = await mountPanel('Check again', unexpected, draft);
  await act(async () => gate.reject(new Error(message)));
  assert.equal(reopened.text(), 'Check again');
  assert.equal(draft.read().text, 'Check again');
});

it.each([
  ['the sent text', 'Check again', 'succeeds', ''],
  ['another text', 'Next question', 'succeeds', 'Next question'],
  ['the sent text', 'Check again', 'has an unclear result', 'Check again'],
])('comes back from another chat with %s (%s) while a held send %s', async (_, text, result, left) => {
  const gate = Promise.withResolvers<void>();
  const { draft, other } = sessionDraft();
  const panel = await mountPanel('Check again', () => gate.promise, draft);
  await panel.send();
  await unmountPanel();
  assert.equal((await mountPanel('', unexpected, other)).text(), 'Other draft');
  await unmountPanel();
  const reopened = await mountPanel('', unexpected, draft);
  if (text !== 'Check again') await reopened.edit(text);
  await act(async () => {
    if (result === 'succeeds') gate.resolve();
    else gate.reject(new AssistantTurnDeliveryUnknown());
  });
  assert.equal(reopened.text(), left);
  assert.equal(draft.read().text, left);
  assert.equal(other.read().text, 'Other draft');
});

async function settleReopenedFile(same: boolean) {
  const gate = Promise.withResolvers<void>();
  const { draft, other } = sessionDraft();
  const file = { id: 'original', name: 'Report.csv', status: 'Attached' as const };
  draft.retain({ text: 'Check again', files: [file] });
  const enqueue = vi.fn(() => gate.promise);
  const panel = await mountPanel('', enqueue, draft);
  await panel.send();
  await unmountPanel();
  assert.equal((await mountPanel('', unexpected, other)).text(), 'Other draft');
  await unmountPanel();
  const files = [{ ...file, id: same ? file.id : 'new' }];
  draft.retain({ text: 'Check again', files });
  const reopened = await mountPanel('', unexpected, draft);
  assert.equal(reopened.text(), 'Check again');
  await act(async () => gate.resolve());
  assert.equal(reopened.text(), same ? '' : 'Check again');
  assert.equal(reopened.host.querySelectorAll('.hub-file').length, same ? 0 : 1);
  assert.deepEqual(draft.read().files, same ? [] : files);
  assert.equal(enqueue.mock.calls.length, 1);
}

it('clears a reopened draft with the same file identities in a new list', () => settleReopenedFile(true));
it('keeps a reopened draft with a replacement file of the same name', () => settleReopenedFile(false));

it.each([false, true])('keeps only the later refusal when a local reply arrives (reopened %s)', async reopen => {
  const { draft } = sessionDraft();
  draft.retain({ text: ASSISTANT_MODEL_COMMAND, files: [] });
  const panel = await mountPanel('', unexpected, draft);
  const refuse = async (name: string) => {
    const input = panel.host.querySelector<HTMLInputElement>('input[type="file"]');
    assert.ok(input);
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['sample'], name)] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  await refuse('first.zip');
  await panel.send();
  await refuse('later.zip');
  assert.equal(panel.host.querySelectorAll('.hub-file').length, 2);
  if (reopen) await panel.show([], false, 1);
  await panel.reply();
  assert.equal(panel.text(), '');
  assert.equal(panel.host.querySelectorAll('.hub-file').length, 1);
  assert.ok(panel.host.querySelector('[aria-label="Remove attachment later.zip"]'));
});

it('keeps a refused command and PDF after the queued editor gets its own local reply', async () => {
  const { draft } = sessionDraft();
  const panel = await mountPanel('', unexpected, draft);
  await panel.show([], true);
  const input = panel.host.querySelector<HTMLInputElement>('input[type="file"]');
  assert.ok(input);
  Object.defineProperty(input, 'files', { value: [new File(['sample'], 'report.pdf')] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  const pdf = () => panel.host.querySelector('[aria-label="Remove attachment report.pdf"]');
  assert.ok(pdf());
  await panel.edit(ASSISTANT_MODEL_COMMAND);
  await panel.send();
  assert.deepEqual(panel.toast.mock.calls, [[{ tone: 'warning', title: 'Message not sent' }]]);
  const edit = panel.host.querySelector<HTMLButtonElement>('button[aria-label="Edit"]');
  assert.ok(edit);
  await act(async () => edit.click());
  assert.equal(panel.text(), item.message);
  await panel.edit(ASSISTANT_MODEL_COMMAND);
  await panel.show([]);
  await panel.send();
  await panel.reply();
  const cancel = [...panel.host.querySelectorAll('button')].find(button => button.textContent === 'Cancel');
  assert.ok(cancel);
  await act(async () => cancel.click());
  assert.equal(panel.text(), ASSISTANT_MODEL_COMMAND);
  assert.ok(pdf());
});

it('ignores a second Send after reopening until the outstanding enqueue ends', async () => {
  const { draft } = sessionDraft();
  const gate = Promise.withResolvers<void>();
  const enqueue = vi.fn(() => gate.promise);
  const panel = await mountPanel('', enqueue, draft);
  await panel.send();
  await unmountPanel();
  const reopened = await mountPanel('', enqueue, draft);
  await reopened.send();
  assert.equal(enqueue.mock.calls.length, 1);
  await act(async () => gate.reject(new Error('Synthetic refusal')));
  assert.equal(reopened.text(), 'Check again');
  await reopened.send();
  assert.equal(enqueue.mock.calls.length, 2);
});

it('clears the sent file once but keeps identical text typed again after reopening during a send', async () => {
  const { draft } = sessionDraft();
  const gate = Promise.withResolvers<void>();
  const enqueue = vi.fn(() => gate.promise);
  draft.retain({ text: 'Check again', files: [{ id: 'sent', name: 'Report.csv', status: 'Attached' }] });
  const panel = await mountPanel('', enqueue, draft);
  await panel.send();
  await unmountPanel();
  const reopened = await mountPanel('', enqueue, draft);
  assert.equal(reopened.host.querySelectorAll('.hub-file').length, 1);
  await reopened.edit('Another question');
  await reopened.edit('Check again');
  await act(async () => gate.resolve());
  assert.equal(reopened.text(), 'Check again');
  assert.equal(reopened.host.querySelectorAll('.hub-file').length, 0);
  assert.deepEqual(draft.read(), { text: 'Check again', files: [] });
  assert.equal(enqueue.mock.calls.length, 1);
});
