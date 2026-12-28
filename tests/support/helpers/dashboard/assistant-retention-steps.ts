import assert from 'node:assert/strict';
import { act } from 'react';
import { ERROR_CATALOG } from '../../../../src/models/failures/error-catalog.js';
import { assistantAccountPort } from '../../fixtures/dashboard/assistant-story-fixtures.js';
import type { RetentionPanel } from './assistant-retention-panel.js';

type PlanUsage = 'enabled' | 'limit-reached' | 'disabled';

export async function refresh(panel: RetentionPanel, planUsage: PlanUsage = 'enabled', email = panel.connected.email) {
  const { account, access, connected, snapshot, show, view } = panel;
  const before = account.getSnapshot(), next = { ...connected, planUsage, email };
  access.resource = { state: 'loaded', account: next };
  snapshot.mockReturnValue(next);
  await show();
  assert.notEqual(account.getSnapshot(), before);
  assert.equal(account.getSnapshot().state, 'connected');
  assert.equal(view.controller.canCompose, planUsage === 'enabled');
}

export async function unread(panel: RetentionPanel, email = panel.connected.email) {
  const { mode, access, connected, snapshot, show, view, unidentified, textOnly } = panel;
  const code = 'CHATGPT_USAGE_UNAVAILABLE' as const, message = ERROR_CATALOG[code].text;
  const held = unidentified || textOnly || mode.includes('before Retry')
    ? { state: 'unavailable' as const, code, message } : { ...connected, email };
  access.resource = { state: 'failed', code, account: held };
  snapshot.mockReturnValue({ state: 'unavailable', code, account: held, message });
  await show();
  assert.equal(view.controller.canCompose, true);
}

export async function switchChats({ other, history, chatId, host, show, subscriptions }: RetentionPanel) {
  if (!other) return;
  const id = other.conversationPort.initial().id;
  await history.chats.select?.(id);
  await show(other);
  assert.equal(subscriptions(), 0);
  assert.equal(history.chats.selectedId?.(), id);
  assert.equal(host.querySelector('textarea')?.value, '');
  await history.refresh(chatId);
  await history.chats.select?.(chatId);
  await show();
  assert.equal(history.chats.selectedId?.(), chatId);
}

export async function changeHeldAccount(panel: RetentionPanel) {
  const { mode, access, show, pushedFinal, initialMissing, unidentified, wire } = panel;
  if (access.key) {
    access.key = mode.endsWith('mode replacement') ? { mode: 'subscription', apiKeyAvailable: true } : { ...access.key };
    await show();
  }
  if (mode === 'pushed unidentified before proof') await unread(panel);
  if (pushedFinal) await verifyPush(panel);
  if (initialMissing) await refresh(panel);
  if (unidentified && !wire.unavailable && mode !== 'pushed unidentified before proof') await unread(panel);
  await changePlan(panel);
  await replaceOwner(panel);
}

async function verifyPush(panel: RetentionPanel) {
  const { view } = panel, revision = view.controller.state.turnQueue?.revision;
  await pushConversation(panel);
  assert.ok(revision !== undefined && view.controller.state.turnQueue && view.controller.state.turnQueue.revision > revision);
}

async function changePlan(panel: RetentionPanel) {
  const { mode } = panel;
  if (mode === 'refresh') await refresh(panel);
  if (mode === 'held quota') await refresh(panel, 'limit-reached');
  if (mode === 'held disabled') await refresh(panel, 'disabled');
  if (mode === 'held usage' || mode === 'wrapped replacement' || mode === 'pushed usage') await unread(panel);
  if (mode === 'wrapped replacement') await unread(panel, 'replacement@example.test');
}

async function replaceOwner(panel: RetentionPanel) {
  const { mode, owner, binding, connected, crossed, show } = panel;
  if (mode === 'email replacement') await refresh(panel, 'enabled', 'replacement@example.test');
  if (mode === 'port replacement') {
    owner.port = assistantAccountPort(connected);
    await show();
  }
  if (mode === 'pushed usage' || crossed) await pushConversation(panel);
  if (mode === 'actor replacement') {
    owner.commands = { ...owner.commands, scope: { ...binding.scope, actorId: 'replacement' } };
    await show();
  }
}

export async function pushConversation(panel: RetentionPanel) {
  const { relay, chatId, rows, crossed, observed, stored, wire, heldView } = panel;
  if (crossed) assert.equal(observed.mock.calls.length, 0);
  observed.mockClear();
  await act(async () => {
    rows.apply([{ model: 'assistant', key: 'chats', value: { state: 'available', value: {
      serverId: crypto.randomUUID(), change: 1, chats: [{ id: chatId, change: 1 }],
    } } }]);
  });
  const pushedView = crossed ? await heldView() : await relay.waitFor(() => observed.mock.calls[0]?.[0], 'the pushed conversation');
  assert.ok(pushedView.messages.some(row => row.id === stored[0]));
  assert.deepEqual([pushedView.turnQueue?.activeId, pushedView.turnQueue?.items.length], [null, 0]);
  wire.pushed = true;
  if (crossed) await releaseCrossedRead(panel, pushedView);
}

async function releaseCrossedRead(panel: RetentionPanel, pushedView: Awaited<ReturnType<RetentionPanel['heldView']>>) {
  const { replaced, observed, checkReads, releaseRead, retained, navigation, toast, view } = panel;
  const messages = view.controller.state.messages;
  if (replaced) await refresh(panel, 'enabled', 'replacement@example.test');
  else await unread(panel);
  assert.equal(observed.mock.calls.length, 0);
  checkReads.heldPush();
  await act(async () => { releaseRead.resolve(); });
  assert.deepEqual(view.controller.state.messages, messages);
  assert.deepEqual(observed.mock.calls, replaced ? [] : [[pushedView]]);
  assert.equal(retained.mock.calls.length, 0);
  assert.deepEqual([navigation.mock.calls.length, toast.mock.calls.length], [0, 0]);
}

export async function releaseSend({ sends, gate }: RetentionPanel) {
  const sending = sends.mock.results[0];
  assert.ok(sending?.type === 'return');
  await act(async () => {
    gate.resolve();
    await sending.value;
  });
}

export async function assertBlockedSend({ host, sends }: RetentionPanel) {
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
  assert.ok(button?.form);
  assert.equal(button.disabled, true);
  const count = sends.mock.calls.length;
  await act(async () => button.click());
  await act(async () => button.form?.requestSubmit());
  assert.equal(sends.mock.calls.length, count);
}

export function assertSendEnabled({ host }: RetentionPanel) {
  assert.equal(host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.disabled, false);
}

export async function editPrompt({ host }: RetentionPanel, text: string) {
  const box = host.querySelector('textarea');
  assert.ok(box);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

export async function revertEdit(panel: RetentionPanel) {
  await editPrompt(panel, 'A different question');
  await editPrompt(panel, panel.prompt);
  assertSendEnabled(panel);
}

export async function attach({ host, relay, session }: RetentionPanel, name: string, data: string) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]');
  assert.ok(input);
  Object.defineProperty(input, 'files', { configurable: true, value: [new File([data], name)] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  await relay.waitFor(() => session.draft.read().files.find(file => file.name === name), name);
}
