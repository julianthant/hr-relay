import assert from 'node:assert/strict';
import { act } from 'react';
import { ERROR_CATALOG } from '../../../../src/models/failures/error-catalog.js';
import type { RetentionPanel } from './assistant-retention-panel.js';
import { assertBlockedSend, assertSendEnabled, attach, changeHeldAccount, pushConversation, refresh, releaseSend, revertEdit, switchChats, unread } from './assistant-retention-steps.js';

type Messages = RetentionPanel['view']['controller']['state']['messages'];

function checkReplacement(panel: RetentionPanel, messages: Messages, acknowledged: boolean) {
  const { view, observed, retained, navigation, toast, checkReads, crossed, stored } = panel;
  assert.deepEqual(view.controller.state.messages, messages);
  assert.deepEqual([observed.mock.calls.length, retained.mock.calls.length, navigation.mock.calls.length, toast.mock.calls.length], [0, 0, 0, 0]);
  checkReads.replacement(crossed, acknowledged, stored[0]);
}

export async function settleQueue(panel: RetentionPanel) {
  const { mode, relay, stored, view, show, session, host, prompt, lifetime, pushedFinal, crossed, replaced, failedReads, observed, wire } = panel;
  await relay.waitFor(() => stored[0], 'a confirmed queue write');
  const messages = view.controller.state.messages;
  await changeHeldAccount(panel);
  await switchChats(panel);
  if (mode === 'remount' || mode === 'held quota') await show(session, 2);
  assert.equal(session.conversationPort.initial().files.length, 0);
  assert.equal(host.querySelector('textarea')?.value, prompt);
  if (mode === 'aborted history') lifetime.abort();
  const email = mode.endsWith('email replacement');
  if (email) checkReplacement(panel, messages, false);
  await releaseSend(panel);
  if (email) checkReplacement(panel, messages, true);
  if (pushedFinal || crossed) assert.ok(failedReads() > 0);
  if (crossed) assert.equal(observed.mock.calls.length, replaced ? 0 : 1);
  if (wire.unavailable) await proveLateSend(panel);
}

async function proveLateSend(panel: RetentionPanel) {
  const { mode, attempts, session, names, unidentified, editedBack } = panel;
  assert.equal(attempts.length, 1);
  assert.equal(session.conversationPort.initial().files.length, 0);
  assert.equal(session.draft.read().files.length, names.length);
  if (mode === 'late usage' || unidentified) await unread(panel);
  if (mode === 'late disabled') await refresh(panel, 'disabled');
  if (mode === 'late quota') await refresh(panel, 'limit-reached');
  if (editedBack) await revertEdit(panel);
  await probeReadback(panel);
}

async function changeLateFiles(panel: RetentionPanel) {
  const { mode, relay, host } = panel;
  if (mode === 'late verified removed' || mode === 'late verified partial') await relay.press(() => host, /^Remove attachment note\.txt$/u);
  if (mode === 'late verified removed') await relay.press(() => host, /^Remove attachment sample\.csv$/u);
  if (mode === 'late verified added') await attach(panel, 'next.txt', 'Next question');
}

async function probeReadback(panel: RetentionPanel) {
  const { mode, relay, host, wire, observed, session, show, textOnly, sends, attempts } = panel;
  const retryOnProof = mode === 'late unidentified text' || mode.startsWith('late verified') && !mode.endsWith(' added');
  await changeLateFiles(panel);
  wire.unavailable = false;
  observed.mockClear();
  const resubmitted = new Set<string>();
  const resubmit = (channel: string) => {
    if (!retryOnProof || resubmitted.has(channel)) return;
    const form = host.querySelector<HTMLFormElement>('form[aria-label="Message composer"]');
    assert.ok(form);
    resubmitted.add(channel);
    form.requestSubmit();
  };
  const stop = session.draft.subscribe(() => resubmit('draft')), detach = session.conversationPort.subscribe(() => resubmit('conversation'));
  try {
    if (retryOnProof) assertSendEnabled(panel);
    await show(session, 1, true);
    await relay.waitFor(() => observed.mock.calls[0], 'the follow-up conversation read');
    if (retryOnProof) {
      assert.deepEqual([...resubmitted], textOnly ? ['draft'] : ['draft', 'conversation']);
      assert.deepEqual([sends.mock.calls.length, attempts.length], [1, 1]);
    }
  } finally {
    detach();
    stop();
  }
}

async function cancelBeforeStorage(panel: RetentionPanel) {
  const { relay, attempts, view, wire, gate, readFailed, conversation, chatId, storeRequest, stored } = panel;
  await relay.waitFor(() => attempts[0], 'the outgoing direct request');
  await act(async () => view.controller.onAction({ type: 'cancel' }));
  assert.equal(wire.directSignal?.aborted, true);
  gate.resolve();
  await readFailed.promise;
  assert.equal(view.turn, 'unknown');
  assert.deepEqual((await conversation(chatId)).messages, []);
  await assertBlockedSend(panel);
  assert.ok(wire.delivery);
  storeRequest.resolve();
  const result = await wire.delivery;
  assert.ok(result.receipt);
  stored.push(result.receipt.messageId);
  await pushConversation(panel);
  await visibleOutcome(panel);
}

export async function settleDirect(panel: RetentionPanel) {
  const { mode, relay, history, chatId, early, retry, rejected, cancelled, repeated, replaced, unidentified } = panel;
  const { wire, stored, view, session, gate, heldView, releaseRead, listFailed } = panel;
  if (early) return cancelBeforeStorage(panel);
  if (retry) return retryFailedTurn(panel);
  if (rejected) await relay.waitFor(() => wire.refusal, 'the pre-acceptance refusal');
  else await relay.waitFor(() => stored[0], 'the accepted direct message');
  assert.equal(view.turn, 'waiting');
  assert.equal(session.conversationPort.initial().files.length, 0);
  const messages = view.controller.state.messages;
  await changeDirectOwner(panel);
  assert.equal(wire.directSignal?.aborted, cancelled || mode === 'direct mode replacement');
  await act(async () => { gate.resolve(); });
  if (repeated) {
    assert.ok((await heldView()).messages.some(row => row.id === stored[0]));
    await refresh(panel);
    await refresh(panel);
    releaseRead.resolve();
  }
  if (mode === 'direct failed list lost response') {
    await assert.rejects(history.refresh(chatId), /List unavailable/u);
    await listFailed.promise;
  }
  if (!replaced && !rejected && !unidentified) return visibleOutcome(panel);
  await checkUnprovenReply(panel, messages);
}

async function checkUnprovenReply({ mode, relay, view, host }: RetentionPanel, messages: Messages) {
  await relay.waitFor(() => view.turn !== 'waiting' ? true : undefined, 'the direct receipt');
  assert.equal(view.turn, mode === 'direct refusal' ? 'idle' : 'unknown');
  if (mode === 'direct refusal') {
    assert.deepEqual(view.controller.state.messages.map(row => row.text), [...messages.slice(0, -1).map(row => row.text), ERROR_CATALOG.ASSISTANT_CONVERSATION_STALE.text]);
    assert.ok(host.textContent?.includes(ERROR_CATALOG.ASSISTANT_CONVERSATION_STALE.text.split('.')[0]));
    assert.equal(host.querySelectorAll('.hub-message.operator').length, 0);
  } else assert.deepEqual(view.controller.state.messages, messages);
}

async function changeDirectOwner(panel: RetentionPanel) {
  const { mode, unidentified, switching, restricted, view } = panel;
  if (mode.startsWith('direct pushed') && !unidentified) await pushConversation(panel);
  if (switching) await switchChats(panel);
  if (mode.startsWith('direct cancel')) await act(async () => view.controller.onAction({ type: 'cancel' }));
  if (mode === 'direct mode replacement') await changeHeldAccount(panel);
  else if (unidentified) await unread(panel);
  else await refresh(panel, restricted ? 'limit-reached' : 'enabled');
  if (mode === 'direct pushed unidentified') await pushConversation(panel);
}

export async function visibleOutcome(panel: RetentionPanel) {
  const { relay, view, retry, checkReads, reads, conversation, history, chatId, attempts, prompt, answer, restricted, host, navigation, toast } = panel;
  await relay.waitFor(() => view.turn === 'idle' ? true : undefined, 'the recovered direct reply');
  if (retry) checkReads.afterRetry();
  reads.assistantConversation = conversation;
  const storedReply = await history.outcome(chatId, attempts[0].messageId);
  assert.ok(storedReply?.text);
  assert.deepEqual(view.controller.state.messages.map(row => row.text), [prompt, storedReply.text]);
  if (answer) assert.match(storedReply.text, /Ask for the rows again before including duplicates\.$/u);
  if (!restricted) assert.ok(host.textContent?.includes(storedReply.text.split('.')[0]));
  assert.deepEqual([navigation.mock.calls.length, toast.mock.calls.length], [0, 0]);
}

async function retryFailedTurn(panel: RetentionPanel) {
  const { mode, relay, view, attempts, session, names, textOnly, checkReads, host } = panel;
  await relay.waitFor(() => view.turn === 'failed' ? true : undefined, 'the failed direct turn');
  assert.equal(attempts.length, 1);
  assert.equal(session.draft.read().files.length, names.length);
  assert.equal(session.conversationPort.initial().files.length, 0);
  if (mode === 'refresh before Retry') await refresh(panel);
  const previous = view.controller;
  if (mode.includes('usage before Retry')) await unread(panel);
  if (mode === 'quota before Retry' || mode === 'disabled before Retry' || mode === 'file usage before Retry') {
    if (mode !== 'file usage before Retry') await refresh(panel, mode === 'disabled before Retry' ? 'disabled' : 'limit-reached');
    await checkBlockedRetry(panel, previous);
    await refresh(panel);
  }
  assert.equal(view.turn, 'failed');
  if (textOnly) checkReads.beforeRetry();
  await relay.press(() => host, /^Retry$/u);
  await relay.waitFor(() => attempts.length === 2 && view.turn !== 'waiting' ? true : undefined, 'the completed retry');
  assert.deepEqual(attempts[1], attempts[0]);
  if (textOnly) await recoverTextRetry(panel);
  assert.equal(view.turn, 'idle');
}

async function checkBlockedRetry(panel: RetentionPanel, previous: RetentionPanel['view']['controller']) {
  const { host, view, attempts } = panel;
  assert.ok(!host.querySelector('button[aria-label="Retry"]'));
  await assertBlockedSend(panel);
  const file = { name: 'quota.txt', bytes: new Uint8Array([1]), mediaType: 'text/plain' };
  await assert.rejects(previous.stageAttachment(file));
  await assert.rejects(view.controller.stageAttachment(file));
  await act(async () => {
    previous.onAction({ type: 'retry' });
    view.controller.onAction({ type: 'retry' });
  });
  assert.equal(attempts.length, 1);
}

async function recoverTextRetry(panel: RetentionPanel) {
  const { relay, view, stored, attempts, session, prompt, host, history, chatId, checkReads } = panel;
  assert.equal(view.turn, 'unknown');
  assert.deepEqual(stored, [attempts[0].messageId]);
  assert.equal(session.draft.blocked(), true);
  assert.deepEqual(view.controller.state.messages.map(row => row.text), [prompt]);
  assert.equal(host.querySelector('textarea')?.value, prompt);
  assert.ok(!host.querySelector('button[aria-label="Retry"]'));
  await assertBlockedSend(panel);
  await relay.waitFor(() => history.observedOutcome(chatId, attempts[0].messageId), 'the receipt refresh while Retry is unknown');
  assert.equal(view.turn, 'unknown');
  assert.deepEqual(view.controller.state.messages.map(row => row.text), [prompt]);
  checkReads.afterRetry();
  await refresh(panel);
  await visibleOutcome(panel);
}
