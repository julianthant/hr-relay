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
const prompt = 'include them anyway' + '!'.repeat(45), title = prompt.slice(0, 55);
const answer = 'Ask for the rows again before including duplicates.';
async function openShell(mode: string, holdSelection = false) {
  const saved = Promise.withResolvers<void>(), response = Promise.withResolvers<void>(), reading = Promise.withResolvers<void>(), readback = Promise.withResolvers<void>();
  const listed = Promise.withResolvers<void>(), loaded = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), received = Promise.withResolvers<void>();
  const relay = await world.open(), { client } = relay;
  await client.readProfileSession();
  const write = client.assistantHistoryWrite?.bind(client), read = client.assistantConversation?.bind(client);
  const change = client.assistantChangeTurn?.bind(client), list = client.assistantHistory?.bind(client);
  assert.ok(write && read && change && list);
  const requests: AssistantM1Request[] = [], renames: AssistantHistoryOperation[] = [];
  const creates: string[] = [], selections: AssistantHistoryOperation[] = [], clears: AssistantHistoryOperation[] = [];
  let selecting = false;
  const queries: DashboardClient = {
    ...client,
    async assistantHistory(signal) {
      const selectionRead = selecting;
      if (selectionRead) {
        reading.resolve();
        await readback.promise;
        if (mode === 'read failure' || mode === 'old failure' && selections.length === 1) throw Error('Selection read failed');
      }
      const rows = await list(signal);
      if (selectionRead || mode === 'manual' && rows.chats[0]?.revision === 3) listed.resolve();
      return rows;
    },
    async assistantHistoryWrite(operation, signal) {
      if (operation.operation === 'create') creates.push(operation.conversationId);
      if (operation.operation === 'clear') clears.push(operation);
      if (operation.operation === 'select' && holdSelection) {
        selections.push(operation);
        const result = await write(operation, signal);
        saved.resolve();
        await response.promise;
        selecting = true;
        return result;
      }
      if (operation.operation === 'rename') {
        renames.push(operation);
        if (mode === 'stale' && renames.length === 1)
          assert.equal((await write({ ...operation, title: 'Other window' })).state, 'saved');
      }
      return write(operation, signal);
    },
    async assistantConversation(id, signal) {
      if ((mode === 'manual' || mode === 'lost' || mode === 'refresh' || mode === 'replacement') && requests.length) await release.promise;
      if (!selecting) return read(id, signal);
      const chat = await read(id, signal);
      loaded.resolve();
      return chat;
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
  const account = assistantAccountPort(connected), snapshot = vi.spyOn(account, 'getSnapshot');
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  const panel = () => host.querySelector<HTMLElement>('#hub-panel-assistant');
  const header = () => panel()?.querySelector('.hub-chat-title')?.textContent;
  const waitTitle = (text: string) => relay.waitFor(() => header() === text ? text : undefined, text);
  const press = (name: RegExp) => relay.press(panel, name);
  async function mount(key: string, expected = 'New chat') {
    const children = createElement(ChatGptAccountContext.Provider, { value: account },
      createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(HubShell, { settingsOpen: false }))));
    await act(async () => root.render(createElement(DashboardClientProvider, { key, client: queries, children })));
    await act(async () => assistantOpen.set(true));
    await waitTitle(expected);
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
  async function startPrompt() {
    await mount('initial');
    await send(prompt);
    await received.promise;
  }
  async function close() {
    response.resolve();
    readback.resolve();
    release.resolve();
    await act(async () => root.unmount());
    assistantOpen.set(false);
    snapshot.mockRestore();
    host.remove();
  }
  const releaseSelection = () => {
    response.resolve();
    return reading.promise;
  };
  const finishReadback = () => act(async () => {
    readback.resolve();
    await Promise.all([listed.promise, loaded.promise]);
  });
  const settle = () => act(async () => { release.resolve(); });
  const waitAnswer = () => relay.waitFor(() => panel()?.textContent?.includes(answer) ? true : undefined, 'the linked reply');
  const refresh = (replace: boolean) => {
    snapshot.mockReturnValue({ ...connected, email: replace ? 'another@example.test' : connected.email });
    return mount('initial');
  };
  return { relay, mount, close, send, startPrompt, edit, press, header, waitTitle, waitAnswer, finishReadback, settle, read, write, refresh,
    creates, listed, loaded, releaseSelection, selections, clears, saved, readback, panel, host, requests, renames, received: received.promise, list };
}
it.each(['direct', 'lost', 'queue', 'stale', 'refresh', 'replacement'])('names only the first answered request after setup with %s', async mode => {
  const screen = await openShell(mode), { relay, requests, renames, panel } = screen;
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
    if (mode === 'replacement') await screen.mount('reopened');
    await screen.waitAnswer();
    if (mode === 'replacement') assert.deepEqual(renames, []);
    else {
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
  const screen = await openShell('manual'), { relay, requests, renames } = screen;
  try {
    await screen.startPrompt();
    const [{ conversationId }] = requests;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await screen.listed.promise;
    });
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
async function answeredRow(screen: Awaited<ReturnType<typeof openShell>>) {
  await screen.startPrompt();
  await screen.press(/^History$/u);
  await screen.settle();
  await screen.waitAnswer();
  const [{ conversationId }] = screen.requests, row = screen.host.querySelector<HTMLButtonElement>('.hub-chat-open[aria-current="true"]');
  assert.ok(row);
  return { conversationId, row };
}
it.each(['eligible', 'double click', 'back', 'manual', 'read failure', 'cancel Rename', 'cancel Delete'])('waits for current History row selection and readback when %s', async mode => {
  const screen = await openShell(mode, true), { host, relay, renames, saved, readback } = screen;
  try {
    const { conversationId, row } = await answeredRow(screen);
    assert.deepEqual(renames, []);
    await act(async () => row.click());
    await saved.promise;
    assert.ok(row.isConnected);
    if (mode === 'double click') await act(async () => row.click());
    assert.deepEqual(screen.selections, [{ operation: 'select', conversationId, expectedRevision: 3 }]);
    assert.deepEqual(renames, []);
    assert.equal((await screen.read(conversationId)).revision, 4);
    if (mode === 'manual') assert.deepEqual(await screen.write({ operation: 'rename', conversationId, expectedRevision: 4, title: 'New chat' }),
      { state: 'saved', conversationId, revision: 5 });
    const cancel = mode.startsWith('cancel');
    if (cancel) {
      await relay.press(() => host.querySelector('.hub-history'), mode === 'cancel Rename' ? /^Rename chat New chat$/u : /^Delete chat New chat$/u);
      await relay.press(() => document, /^Cancel$/u);
      assert.ok(!document.querySelector('[role="dialog"]'));
    }
    const back = cancel || mode === 'back';
    if (back) await relay.press(() => host.querySelector('.hub-slot-header'), /^History$/u);
    await screen.releaseSelection();
    assert.deepEqual(renames, []);
    assert.equal(row.isConnected, !back);
    readback.resolve();
    const eligible = back || ['eligible', 'double click'].includes(mode);
    if (mode === 'read failure') {
      await relay.waitFor(() => host.querySelector('.hub-history')?.textContent?.includes('Selection read failed') || undefined, 'selection failure');
      assert.ok(row.isConnected);
    } else {
      await relay.waitFor(() => !row.isConnected || undefined, 'selected chat');
      await screen.waitTitle(eligible ? title : 'New chat');
    }
    assert.deepEqual(renames, eligible ? [{ operation: 'rename', conversationId, expectedRevision: 4, title }] : []);
    const stored = await screen.read(conversationId);
    assert.equal(stored.revision, mode === 'read failure' ? 4 : 5);
    assert.equal(stored.title, eligible ? title : 'New chat');
    if (cancel) {
      await screen.mount('reopened', title);
      assert.equal((await screen.list()).selectedId, conversationId);
      assert.deepEqual(screen.clears, []);
      assert.deepEqual(renames, [{ operation: 'rename', conversationId, expectedRevision: 4, title }]);
    }
  } finally { await screen.close(); }
});
function heldEditDialog() {
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  const cancel = [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Cancel'), close = dialog.querySelector<HTMLButtonElement>('[aria-label="Close"]');
  assert.ok(cancel && close);
  assert.ok(cancel.disabled && dialog.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled);
  return { dialog, cancel, close };
}
it.each(['rename', 'delete', 'read failure', 'concurrent rename'])('waits for the held History selection before a manual edit with %s', async mode => {
  const screen = await openShell(mode, true), { host, relay, renames, selections, clears } = screen;
  const history = () => host.querySelector('.hub-history');
  try {
    const { conversationId, row } = await answeredRow(screen);
    await act(async () => row.click());
    await screen.saved.promise;
    assert.equal((await screen.read(conversationId)).revision, 4);
    if (mode === 'delete') {
      await relay.press(history, /^Delete chat New chat$/u);
      await relay.press(() => document, /^Delete$/u);
    } else {
      await relay.press(history, /^Rename chat New chat$/u);
      await relay.type(() => document, 'Chat title', 'My title');
      await relay.press(() => document, /^Save$/u);
    }
    assert.deepEqual([renames, clears], [[], []]);
    const { dialog, cancel, close } = heldEditDialog();
    await act(async () => cancel.click());
    await act(async () => close.click());
    assert.ok(dialog.isConnected);
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    assert.ok(dialog.isConnected);
    await act(async () => { document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true })); });
    assert.ok(dialog.isConnected);
    if (mode === 'concurrent rename') {
      const result = await screen.write({ operation: 'rename', conversationId, expectedRevision: 4, title: 'Other window' });
      assert.deepEqual(result, { state: 'saved', conversationId, revision: 5 });
    }
    await screen.releaseSelection();
    assert.deepEqual([renames, clears], [[], []]);
    screen.readback.resolve();
    if (mode === 'read failure' || mode === 'concurrent rename') {
      const reason = mode === 'read failure' ? 'Selection read failed' : 'This chat changed elsewhere';
      await relay.waitFor(() => history()?.textContent?.includes(reason) || undefined, reason);
      const stored = await screen.read(conversationId);
      assert.deepEqual([stored.title, stored.revision], mode === 'read failure' ? ['New chat', 4] : ['Other window', 5]);
    } else {
      const confirmation = mode === 'delete' ? 'Chat deleted.' : 'Chat renamed.';
      await relay.waitFor(() => host.textContent?.includes(confirmation) || undefined, confirmation);
      if (mode === 'delete') assert.ok(!(await screen.list()).chats.some(chat => chat.id === conversationId));
      else {
        assert.equal(history()?.querySelector('.hub-chat-open strong')?.textContent, 'My title');
        const stored = await screen.read(conversationId);
        assert.deepEqual([stored.title, stored.revision], ['My title', 5]);
      }
    }
    assert.ok(!dialog.isConnected);
    assert.ok(history());
    assert.deepEqual(selections, [{ operation: 'select', conversationId, expectedRevision: 3 }]);
    assert.deepEqual(clears, mode === 'delete' ? [{ operation: 'clear', conversationId, expectedRevision: 4 }] : []);
    assert.deepEqual(renames, mode === 'rename' ? [{ operation: 'rename', conversationId, expectedRevision: 4, title: 'My title' }] : []);
  } finally { await screen.close(); }
});
async function twoChats(screen: Awaited<ReturnType<typeof openShell>>) {
  const { relay } = screen;
  await screen.startPrompt();
  const [{ conversationId }] = screen.requests;
  await screen.press(/^History$/u);
  await relay.press(() => screen.host.querySelector('.hub-slot-header'), /^New chat$/u);
  await relay.waitFor(() => screen.host.querySelector('.hub-chat-title') !== null && !screen.panel()?.querySelector('.hub-message.operator') ? true : undefined, 'new empty chat');
  await screen.edit('Another draft');
  await screen.settle();
  assert.deepEqual(screen.renames, []);
  await screen.press(/^History$/u);
  const previous = screen.host.querySelector<HTMLButtonElement>('.hub-chat-row[data-current="false"] .hub-chat-open');
  const current = screen.host.querySelector<HTMLButtonElement>('.hub-chat-open[aria-current="true"]');
  const other = (await screen.list()).chats.find(row => row.id !== conversationId);
  assert.ok(previous && current && other);
  return { previous, current, conversationId, other };
}
async function heldRows(screen: Awaited<ReturnType<typeof openShell>>, queue = true) {
  const rows = await twoChats(screen);
  await act(async () => rows.current.click());
  await screen.saved.promise;
  assert.ok(rows.previous.isConnected);
  if (queue) await act(async () => rows.previous.click());
  return rows;
}
it('keeps a confirmed rename after leaving and returning to a queued History row', async () => {
  const screen = await openShell('switch', true), { relay, host, selections, renames } = screen;
  try {
    const { conversationId, other } = await heldRows(screen);
    await relay.press(() => host.querySelector('.hub-slot-header'), /^History$/u);
    await screen.press(/^History$/u);
    const row = () => host.querySelector('.hub-chat-row[data-current="false"]');
    await relay.press(row, /^Rename chat New chat$/u);
    await relay.type(() => document, 'Chat title', 'Kept title');
    await relay.press(() => document, /^Save$/u);
    await screen.releaseSelection();
    screen.readback.resolve();
    await relay.waitFor(() => row()?.querySelector('strong')?.textContent === 'Kept title' ? true : undefined, 'confirmed rename');
    assert.deepEqual(selections, [{ operation: 'select', conversationId: other.id, expectedRevision: 1 }]);
    assert.deepEqual(renames, [{ operation: 'rename', conversationId, expectedRevision: 3, title: 'Kept title' }]);
    assert.equal((await screen.list()).selectedId, other.id);
    const saved = await screen.read(conversationId);
    assert.deepEqual([saved.title, saved.revision], ['Kept title', 4]);
    assert.equal(screen.requests.length, 1);
  } finally { await screen.close(); }
});
it.each(['Back', 'New chat'])('drops an unsent History selection after %s while the current save is held', async exit => {
  const screen = await openShell('switch', true), { relay, host, creates, selections, renames, requests } = screen;
  const composer = () => screen.panel()?.querySelector('textarea')?.value;
  try {
    const { current, conversationId, other } = await heldRows(screen);
    const first = { operation: 'select', conversationId: other.id, expectedRevision: 1 };
    assert.deepEqual(selections, [first]);
    const back = exit === 'Back';
    await relay.press(() => host.querySelector('.hub-slot-header'), back ? /^History$/u : /^New chat$/u);
    const draft = back ? 'Another draft' : '';
    await relay.waitFor(() => !current.isConnected && composer() === draft ? true : undefined, 'chosen chat');
    assert.equal(creates.length, back ? 2 : 3);
    const chosen = back ? other.id : creates[2];
    assert.ok(chosen && chosen !== conversationId && (back || chosen !== other.id));
    assert.equal((await screen.list()).selectedId, chosen);
    if (back) await screen.press(/^History$/u);
    await screen.releaseSelection();
    assert.deepEqual(selections, [first]);
    await screen.finishReadback();
    assert.deepEqual(selections, [first]);
    assert.equal(Boolean(host.querySelector('.hub-history')), back);
    assert.equal(screen.header(), 'New chat');
    assert.equal(composer(), draft);
    assert.equal((await screen.list()).selectedId, chosen);
    assert.equal((await screen.read(other.id)).revision, 2);
    const untouched = await screen.read(conversationId);
    assert.deepEqual([untouched.title, untouched.revision], ['New chat', 3]);
    await screen.mount('reopened');
    await relay.waitFor(() => screen.panel()?.querySelector('.hub-chat-title:enabled'), 'loaded history after reopening');
    assert.equal(screen.header(), 'New chat');
    assert.equal((await screen.list()).selectedId, chosen);
    assert.equal(composer(), draft);
    assert.ok(!screen.panel()?.textContent?.includes(answer));
    assert.deepEqual([selections, renames, screen.clears], [[first], [], []]);
    assert.equal(requests.length, 1);
    assert.equal(creates.length, back ? 2 : 3);
  } finally { await screen.close(); }
});
it.each(['double click', 'A to B to A'])('keeps a delayed answer with its original chat through a switch and reselect with %s', async mode => {
  const screen = await openShell('switch', true), { requests, renames } = screen;
  try {
    const { previous, current, conversationId, other } = await twoChats(screen);
    await act(async () => previous.click());
    await screen.saved.promise;
    const first = { operation: 'select', conversationId, expectedRevision: 3 }, distinct = mode === 'A to B to A';
    assert.ok(current.isConnected);
    if (distinct) await act(async () => current.click());
    assert.ok(previous.isConnected);
    await act(async () => previous.click());
    assert.deepEqual(screen.selections, [first]);
    await screen.releaseSelection();
    assert.deepEqual(screen.selections, [first]);
    assert.deepEqual(renames, []);
    screen.readback.resolve();
    await screen.waitTitle(title);
    const revision = distinct ? 5 : 4;
    assert.deepEqual(screen.selections, distinct ? [first, { operation: 'select', conversationId: other.id, expectedRevision: 1 },
      { ...first, expectedRevision: 4 }] : [first]);
    assert.deepEqual(renames, [{ operation: 'rename', conversationId, expectedRevision: revision, title }]);
    assert.equal((await screen.list()).selectedId, conversationId);
    assert.equal((await screen.read(conversationId)).revision, revision + 1);
    const retained = await screen.read(other.id);
    assert.deepEqual([retained.composer, retained.revision], ['Another draft', distinct ? 2 : 1]);
    await screen.press(/^History$/u);
    assert.equal(screen.host.querySelector('.hub-chat-open[aria-current="true"] strong')?.textContent, title);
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
    await screen.startPrompt();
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
const editPaths = [
  { path: 'cleared before confirmation', repeat: false, conflict: true, aRevision: 2, bRevision: 3 },
  { path: 'cleared after confirmation', repeat: false, conflict: true, aRevision: 2, bRevision: 3 },
  { path: 'queued', repeat: false, conflict: false, aRevision: 2, bRevision: 4 },
  { path: 'conflict', repeat: false, conflict: true, aRevision: 2, bRevision: 4 },
  { path: 'open', repeat: false, conflict: true, aRevision: 2, bRevision: 4 },
  { path: 'reentry', repeat: true, conflict: false, aRevision: 2, bRevision: 3 },
  { path: 'consecutive', repeat: true, conflict: false, aRevision: 3, bRevision: 4 },
];
function expectedEdit({ path, repeat, aRevision, bRevision, conflict }: typeof editPaths[number], a: string, b: string, rename: boolean) {
  const attempts = [{ operation: 'select', conversationId: a, expectedRevision: 1 }];
  if (['queued', 'consecutive'].includes(path)) attempts.push({ operation: 'select', conversationId: b, expectedRevision: bRevision - 1 });
  if (path === 'consecutive') attempts.push({ operation: 'select', conversationId: a, expectedRevision: 2 });
  const rows = [{ id: a, title: 'New chat', revision: aRevision }, { id: b, title: 'New chat', revision: bRevision }];
  const index = repeat ? 0 : 1, edited = rows[index], edit = { conversationId: edited.id, expectedRevision: edited.revision };
  if (path.startsWith('cleared')) rows.pop();
  else if (conflict) edited.title = 'Other window';
  else if (rename) rows[index] = { ...edited, title: 'Kept title', revision: edited.revision + 1 };
  else rows.splice(index, 1);
  const selected = rows.length === 1 ? rows[0].id : attempts.at(-1)?.conversationId, name = rows.find(row => row.id === selected)?.title;
  assert.ok(typeof name === 'string');
  return { attempts, edit, rows, selected, name };
}
it.each(editPaths.flatMap(row => (row.path === 'cleared after confirmation' ? ['Rename', 'Delete', 'Select'] : ['Rename', 'Delete']).map(action => {
  const selecting = action === 'Select', rename = action === 'Rename', open = row.path === 'open' || row.path === 'cleared before confirmation', cleared = row.path.startsWith('cleared');
  const result = selecting || row.path === 'conflict' ? 'HUB_CHAT_UNAVAILABLE' : row.conflict ? 'This chat changed elsewhere' : rename ? 'Chat renamed.' : 'Chat deleted.';
  return { ...row, action, selecting, rename, open, cleared, result, confirmEarly: !open && !selecting, queue: selecting || !open && !cleared };
})))(
  'binds History $action to the displayed revision through $path', async scenario => {
    const screen = await openShell('switch', true), { host, relay, selections, renames, clears } = screen;
    const { path, repeat, conflict, selecting, rename, open, cleared, result, queue } = scenario;
    try {
      const { current, conversationId: b, other: { id: a } } = await heldRows(screen, queue);
      if (repeat) {
        assert.ok(current.isConnected);
        await act(async () => current.click());
      }
      if (path === 'reentry') {
        await relay.press(() => host.querySelector('.hub-slot-header'), /^History$/u);
        await screen.press(/^History$/u);
      }
      const row = () => host.querySelector(`.hub-chat-row[data-current="${repeat}"]`);
      if (!selecting) await relay.press(row, rename ? /^Rename chat New chat$/u : /^Delete chat New chat$/u);
      if (rename) await relay.type(() => document, 'Chat title', 'Kept title');
      const confirm = () => relay.press(() => document, rename ? /^Save$/u : /^Delete$/u);
      if (scenario.confirmEarly) await confirm();
      assert.deepEqual([renames, clears], [[], []]);
      if (cleared) assert.deepEqual(await screen.write({ operation: 'clear', conversationId: b, expectedRevision: 3 }),
        { state: 'cleared', conversationId: b, transmissionMayHaveStarted: false });
      else if (conflict) assert.deepEqual(await screen.write({ operation: 'rename', conversationId: b, expectedRevision: 3, title: 'Other window' }),
        { state: 'saved', conversationId: b, revision: 4 });
      await screen.releaseSelection();
      assert.deepEqual([renames, clears], [[], []]);
      await screen.finishReadback();
      if (open) {
        const shows = (text: string) => row()?.textContent?.includes(text);
        if (cleared) assert.ok(shows('New chat'));
        else await relay.waitFor(() => shows('Other window') || undefined, 'updated row behind dialog');
        await confirm();
      }
      await relay.waitFor(() => !document.querySelector('[role="dialog"]') && host.textContent?.includes(result) || undefined, result);
      const { attempts, edit, rows, selected, name } = expectedEdit(scenario, a, b, rename);
      await screen.mount('reopened', name);
      await relay.waitFor(() => screen.panel()?.querySelector('.hub-chat-title:enabled'), 'reopened selection');
      assert.equal(screen.header(), name);
      const { selectedId, chats } = await screen.list();
      assert.deepEqual([selectedId, chats.map(({ id, title, revision }) => ({ id, title, revision }))], [selected, rows]);
      for (const chat of chats) {
        const stored = await screen.read(chat.id);
        assert.deepEqual([stored.title, stored.revision], [chat.title, chat.revision]);
      }
      assert.deepEqual(selections, attempts);
      assert.deepEqual(renames, result === 'Chat renamed.' ? [{ operation: 'rename', ...edit, title: 'Kept title' }] : []);
      assert.deepEqual(clears, result === 'Chat deleted.' ? [{ operation: 'clear', ...edit }] : []);
      if (path === 'conflict') {
        await screen.press(/^History$/u);
        await relay.press(() => host.querySelector('.hub-history'), /^Other window/u);
        await screen.waitTitle('Other window');
        assert.deepEqual(selections, [...attempts, { operation: 'select', conversationId: b, expectedRevision: 4 }]);
        assert.deepEqual([renames, clears, (await screen.list()).selectedId], [[], [], b]);
        const stored = await screen.read(b);
        assert.deepEqual([stored.title, stored.revision], ['Other window', 5]);
      }
      assert.equal(screen.requests.length, 1);
    } finally { await screen.close(); }
  });
it('selects once on reentry after the prior History visit fails', async () => {
  const screen = await openShell('old failure', true), { host, relay, selections } = screen;
  try {
    const { conversationId, other } = await heldRows(screen);
    await relay.press(() => host.querySelector('.hub-slot-header'), /^History$/u);
    await screen.press(/^History$/u);
    const row = host.querySelector<HTMLButtonElement>('.hub-chat-row[data-current="false"] .hub-chat-open');
    assert.ok(row?.isConnected);
    await act(async () => row.click());
    const first = { operation: 'select', conversationId: other.id, expectedRevision: 1 };
    assert.deepEqual(selections, [first]);
    await screen.releaseSelection();
    screen.readback.resolve();
    await screen.waitTitle(title);
    await screen.mount('reopened', title);
    const list = await screen.list();
    assert.equal(list.selectedId, conversationId);
    assert.deepEqual(list.chats.map(chat => [chat.id, chat.title, chat.revision]), [[other.id, 'New chat', 2], [conversationId, title, 5]]);
    assert.deepEqual(selections, [first, { operation: 'select', conversationId, expectedRevision: 3 }]);
    assert.deepEqual(screen.renames, [{ operation: 'rename', conversationId, expectedRevision: 4, title }]);
    assert.deepEqual(screen.clears, []);
  } finally { await screen.close(); }
});
