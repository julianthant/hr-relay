// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import type { DashboardClient } from '../../../../src/dashboard/client/index.js';
import { ToastProvider, TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { DashboardClientProvider } from '../../../../src/dashboard/state/client-context.js';
import { ChatGptAccountContext } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { assistantOpen } from '../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js';
import { HubShell } from '../../../../src/dashboard/surfaces/shell/hub-shell.js';
import { ASSISTANT_MODEL_COMMAND, type AssistantHistoryOperation, type AssistantM1Request } from '../../../../src/models/dashboard/assistant.js';
import { assistantAccountPort } from '../../../support/fixtures/dashboard/assistant-story-fixtures.js';
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from '../../../support/fixtures/dashboard/fixture-chatgpt-account.js';
import { createRunJourneyWorld } from '../../../support/helpers/dashboard/run-journey-world.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);
const prompt = 'include them anyway' + '!'.repeat(45);
const answer = 'Ask for the rows again before including duplicates.';
const title = prompt.slice(0, 55);

async function openShell(mode: string) {
  const relay = await world.open(), { client } = relay;
  await client.readProfileSession();
  const { assistantHistoryWrite: write, assistantConversation: read, assistantChangeTurn: change } = client;
  assert.ok(write && read && change && client.assistantHistory);
  const requests: AssistantM1Request[] = [], renames: AssistantHistoryOperation[] = [];
  const release = Promise.withResolvers<void>(), received = Promise.withResolvers<void>();
  const queries: DashboardClient = {
    ...client,
    async assistantHistoryWrite(operation, signal) {
      if (operation.operation === 'rename') {
        renames.push(operation);
        if (mode === 'stale' && renames.length === 1) {
          const result = await write({ ...operation, title: 'Other window' });
          assert.equal(result.state, 'saved');
        }
      }
      return write(operation, signal);
    },
    async assistantConversation(id, signal) {
      if ((mode === 'lost' || mode === 'refresh') && requests.length) await release.promise;
      return read(id, signal);
    },
    async assistantRespond(request) {
      requests.push(request);
      const result = await client.assistantRespond(request);
      received.resolve();
      await release.promise;
      if (mode === 'lost') throw Error('Lost reply');
      return result;
    },
    async assistantChangeTurn(operation, signal) {
      assert.ok(operation.operation === 'enqueue');
      requests.push(operation.request);
      const result = await change(operation, signal);
      if (result.state === 'refused') received.reject(Error(result.code));
      else received.resolve();
      await release.promise;
      return result;
    },
  };
  if (mode !== 'queue') delete queries.assistantChangeTurn;
  const connected = FIXTURE_CHATGPT_OCR_AVAILABLE.account;
  assert.ok(connected.state === 'connected');
  const account = assistantAccountPort(connected);
  const snapshot = vi.spyOn(account, 'getSnapshot');
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  const panel = () => host.querySelector<HTMLElement>('#hub-panel-assistant');
  const header = () => panel()?.querySelector('.hub-chat-title')?.textContent;
  const waitTitle = (text: string) => relay.waitFor(() => header() === text ? text : undefined, text);
  const press = (name: RegExp) => relay.press(panel, name);
  async function mount(key: string) {
    const children = createElement(ChatGptAccountContext.Provider, { value: account },
      createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(HubShell, { settingsOpen: false }))));
    await act(async () => root.render(createElement(DashboardClientProvider, { key, client: queries, children })));
    await act(async () => assistantOpen.set(true));
    await waitTitle('New chat');
  }
  async function edit(text: string) {
    const field = panel()?.querySelector('textarea');
    assert.ok(field);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  async function send(text: string) {
    await edit(text);
    await press(/^Send message$/u);
  }
  async function close() {
    release.resolve();
    await act(async () => root.unmount());
    assistantOpen.set(false);
    snapshot.mockRestore();
    host.remove();
  }
  const settle = () => act(async () => { release.resolve(); });
  const waitAnswer = () => relay.waitFor(() => panel()?.textContent?.includes(answer) ? true : undefined, 'the linked reply');
  const refresh = (replace: boolean) => {
    snapshot.mockReturnValue({ ...connected, email: replace ? 'another@example.test' : connected.email });
    return mount('initial');
  };
  return { relay, mount, close, send, edit, press, header, waitTitle, waitAnswer, settle, read, write, refresh,
    panel, host, requests, renames, received: received.promise, list: client.assistantHistory };
}

it.each(['direct', 'lost', 'queue', 'stale', 'refresh', 'replacement'])('names only the first answered request after setup with %s', async mode => {
  const screen = await openShell(mode);
  const { relay, requests, renames, panel } = screen;
  try {
    await screen.mount('initial');
    await screen.send(ASSISTANT_MODEL_COMMAND);
    await relay.waitFor(() => panel()?.textContent?.includes('Assistant model:') ? true : undefined, 'setup reply');
    assert.deepEqual(renames, []);
    if (mode === 'queue') {
      await relay.press(() => panel()?.querySelector('.hub-header-actions') ?? null, /^New chat$/u);
      await relay.waitFor(() => panel()?.textContent?.includes('How can I help?') ? true : undefined, 'fresh chat after setup');
    }
    await screen.send(prompt);
    await screen.received;
    const [{ conversationId, messageId }] = requests;
    await screen.edit('Keep my next draft');
    if (mode === 'queue') await screen.press(/^History$/u);
    if (mode === 'replacement' || mode === 'refresh') await screen.refresh(mode === 'replacement');
    assert.deepEqual(renames, []);
    await screen.settle();
    if (mode === 'replacement') {
      await screen.mount('reopened');
      await screen.waitAnswer();
      assert.deepEqual(renames, []);
    } else {
      await screen.waitAnswer();
      if (mode === 'queue') {
        assert.deepEqual(renames, []);
        await relay.press(() => screen.host.querySelector('.hub-slot-header'), /^History$/u);
      }
      const expected = mode === 'stale' ? 'Other window' : title;
      await screen.waitTitle(expected);
      assert.equal(panel()?.querySelector('textarea')?.value, 'Keep my next draft');
      await screen.press(/^History$/u);
      assert.equal(screen.host.querySelector('.hub-chat-open strong')?.textContent, expected);
      assert.deepEqual(renames, [{ operation: 'rename', conversationId, expectedRevision: mode === 'queue' ? 3 : 4, title }]);
      assert.equal((await screen.read(conversationId)).title, expected);
    }
    assert.equal(requests.length, 1);
    const saved = await screen.read(conversationId);
    assert.deepEqual(saved.messages.filter(row => row.kind === 'turn').map(row => [row.id, row.delivery]), [[messageId, 'answered']]);
    assert.deepEqual([relay.stored.writeIntents(), relay.stored.writeAttempts()], [0, []]);
  } finally { await screen.close(); }
});

it.each(['header', 'history'])('preserves an identical manual title from the %s before a delayed answer and after reopening and sending again', async source => {
  const screen = await openShell('manual');
  const { relay, requests, renames } = screen;
  try {
    await screen.mount('initial');
    await screen.send(prompt);
    await screen.received;
    const [{ conversationId }] = requests;
    if (source === 'history') {
      await screen.press(/^History$/u);
      await relay.press(() => screen.host.querySelector('.hub-history'), /^Rename chat New chat$/u);
    } else {
      const header = screen.panel()?.querySelector<HTMLButtonElement>('.hub-chat-title');
      assert.ok(header);
      await act(async () => header.click());
    }
    await screen.settle();
    await screen.waitAnswer();
    assert.deepEqual(renames, []);
    await relay.press(() => document, /^Save$/u);
    await relay.waitFor(() => screen.host.textContent?.includes('Chat renamed.') ? true : undefined, 'rename confirmation');
    await screen.mount('reopened');
    await screen.waitAnswer();
    await screen.send('include them anyway');
    await relay.waitFor(() => requests[1], 'second send');
    await relay.waitFor(() => screen.panel()?.querySelector('textarea')?.value === '' ? true : undefined, 'second receipt');
    assert.equal(screen.header(), 'New chat');
    assert.deepEqual(renames, [{ operation: 'rename', conversationId, expectedRevision: 3, title: 'New chat' }]);
    const reopened = await screen.read(conversationId);
    assert.equal(reopened.title, 'New chat');
    assert.deepEqual(reopened.messages.filter(row => row.kind === 'turn').map(row => row.id), requests.map(request => request.messageId));
    assert.equal(requests.length, 2);
  } finally { await screen.close(); }
});

it('keeps a delayed answer with its original chat through a switch and reselect', async () => {
  const screen = await openShell('switch');
  const { relay, requests, renames } = screen;
  try {
    await screen.mount('initial');
    await screen.send(prompt);
    await screen.received;
    const [{ conversationId }] = requests;
    await screen.press(/^History$/u);
    await relay.press(() => screen.host.querySelector('.hub-slot-header'), /^New chat$/u);
    await relay.waitFor(() => screen.host.querySelector('.hub-chat-title') !== null && !screen.panel()?.querySelector('.hub-message.operator') ? true : undefined, 'new empty chat');
    await screen.edit('Another draft');
    await screen.settle();
    assert.deepEqual(renames, []);
    await screen.press(/^History$/u);
    const previous = screen.host.querySelector<HTMLButtonElement>('.hub-chat-row[data-current="false"] .hub-chat-open');
    assert.ok(previous);
    await act(async () => previous.click());
    await screen.waitTitle(title);
    assert.deepEqual(renames, [{ operation: 'rename', conversationId, expectedRevision: 4, title }]);
    const other = (await screen.list()).chats.find(row => row.id !== conversationId);
    assert.ok(other);
    assert.equal((await screen.read(other.id)).composer, 'Another draft');
    assert.equal(requests.length, 1);
  } finally { await screen.close(); }
});

it('leaves a failed reply unnamed even after another turn answers', async () => {
  const screen = await openShell('failed');
  try {
    await screen.mount('initial');
    await screen.send('Read this note');
    await screen.received;
    await screen.settle();
    const [{ conversationId, messageId }] = screen.requests;
    await screen.relay.waitFor(() => screen.panel()?.querySelector('[role=alert]'), 'the refusal');
    const failed = await screen.read(conversationId);
    assert.deepEqual(failed.messages.map(row => [row.id, row.delivery]), [[messageId, 'refused']]);
    await screen.send(prompt);
    await screen.waitAnswer();
    assert.equal(screen.header(), 'New chat');
    assert.deepEqual(screen.renames, []);
    assert.equal(screen.requests.length, 2);
  } finally { await screen.close(); }
});

it('discards a hidden candidate when another window saves the same title before readback', async () => {
  const screen = await openShell('lost');
  try {
    await screen.mount('initial');
    await screen.send(prompt);
    await screen.received;
    const [{ conversationId }] = screen.requests;
    await screen.press(/^History$/u);
    const changed = await screen.write({ operation: 'rename', conversationId, expectedRevision: 3, title: 'New chat' });
    assert.deepEqual(changed, { state: 'saved', conversationId, revision: 4 });
    await screen.settle();
    await screen.waitAnswer();
    assert.deepEqual(screen.renames, []);
    await screen.relay.press(() => screen.host.querySelector('.hub-slot-header'), /^History$/u);
    assert.equal(screen.header(), 'New chat');
    assert.deepEqual(screen.renames, []);
    assert.equal((await screen.read(conversationId)).revision, 4);
    assert.equal(screen.requests.length, 1);
  } finally { await screen.close(); }
});
