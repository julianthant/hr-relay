import assert from 'node:assert/strict';
import { act } from 'react';
import { settleDirect, settleQueue, visibleOutcome } from './assistant-retention-delivery.js';
import { openRetentionPanel, type RetentionPanel } from './assistant-retention-panel.js';
import { verifyConversation, type RetentionMode } from './assistant-retention-scenario.js';
import { assertBlockedSend, assertSendEnabled, attach, editPrompt, refresh, releaseSend, revertEdit, unread } from './assistant-retention-steps.js';
import type { createRunJourneyWorld } from './run-journey-world.js';

async function recoverIdentity(panel: RetentionPanel) {
  const { mode, retained, host, prompt, session, names, pushedFinal, attempts, show } = panel;
  assert.equal(retained.mock.calls.length, 0);
  assert.equal(host.querySelector('textarea')?.value, prompt);
  assert.deepEqual(session.draft.read().files.map(file => file.name), names);
  if (mode === 'late unidentified edited text') assertSendEnabled(panel);
  else await assertBlockedSend(panel);
  await changeHeldFiles(panel);
  if (pushedFinal) await checkHold(panel);
  assert.equal(attempts.length, 1);
  await recoverOwner(panel);
  if (mode === 'pushed unidentified partial' || mode.endsWith(' added')) await show(session, 2);
}

async function changeHeldFiles(panel: RetentionPanel) {
  const { mode, relay, host, session, pushedFinal, textOnly } = panel;
  if (!pushedFinal || textOnly) return;
  await relay.press(() => host, /^Remove attachment note\.txt$/u);
  if (mode !== 'pushed unidentified removed') {
    assert.deepEqual(session.draft.read().files.map(file => file.name), ['sample.csv']);
    if (mode.endsWith(' added')) await attach(panel, 'next.txt', 'Next question');
  } else {
    await relay.press(() => host, /^Remove attachment sample\.csv$/u);
    assert.deepEqual(session.draft.read().files, []);
    await assertBlockedSend(panel);
  }
}

async function checkHold(panel: RetentionPanel) {
  await assertBlockedSend(panel);
  assert.equal(panel.sends.mock.calls.length, 1);
  assert.equal(panel.view.controller.queue?.unresolved(), undefined);
}

async function recoverOwner(panel: RetentionPanel) {
  const { mode, lifetime, view, chatId, pushedFinal } = panel;
  if (mode === 'unidentified aborted history') lifetime.abort();
  if (mode === 'unidentified session replacement') view.controller.forgetSession(chatId);
  if (mode === 'unidentified edited draft') await editPrompt(panel, 'A different question');
  if (mode === 'pushed unidentified edited') await revertEdit(panel);
  if (mode === 'unidentified replacement' || mode === 'pushed unidentified replacement') {
    await refresh(panel, 'enabled', 'replacement@example.test');
    if (pushedFinal) await checkHold(panel);
  }
  await refresh(panel);
  await refresh(panel);
}

async function checkResubmit(panel: RetentionPanel) {
  const { mode, initialMissing, editedBack, replaced, rejected, host, prompt } = panel;
  if (initialMissing || mode === 'pushed unidentified replacement') {
    assert.equal(host.querySelector('textarea')?.value, prompt);
    await assertBlockedSend(panel);
    await editPrompt(panel, 'A different question');
    assertSendEnabled(panel);
  } else if (editedBack || mode.endsWith(' added')) {
    assert.equal(host.querySelector('textarea')?.value, prompt);
    assertSendEnabled(panel);
  } else if (!replaced && !rejected && mode !== 'unidentified edited draft') {
    const send = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]'), form = host.querySelector<HTMLFormElement>('form[aria-label="Message composer"]');
    assert.ok(form);
    await act(async () => send ? send.click() : form.requestSubmit());
  }
}

async function verifyStoredSend(panel: RetentionPanel) {
  const { relay, sends, spreadsheet, staged, registered, create, save, registration, textOnly, direct, retry, operations, attempts, order, stored, prompt, rejected, wire } = panel;
  await checkResubmit(panel);
  assert.equal(sends.mock.calls.length, 1);
  const count = spreadsheet ? 1 : 0;
  assert.deepEqual([staged, registered, create, save, registration].map(spy => spy.mock.calls.length), [textOnly ? 0 : 1, count, count, 0, count]);
  if (spreadsheet) await verifyWorkbook(panel);
  assert.deepEqual(operations, direct ? [] : ['enqueue']);
  assert.equal(attempts.length, retry ? 2 : 1);
  assert.deepEqual(order, [...(textOnly ? [] : ['staged']), ...(spreadsheet ? ['registered'] : []), ...attempts.map(() => 'request')]);
  await verifyConversation(panel, attempts, stored, { prompt, textOnly, rejected, refusal: wire.refusal });
  assert.deepEqual(relay.stored.writeCountAndAttempts(), [0, []]);
}

async function verifyWorkbook({ client, registered, create, registration }: RetentionPanel) {
  const registeredFile = registration.mock.results[0], created = create.mock.results[0];
  assert.ok(registeredFile.type === 'return' && created.type === 'return');
  const result = await registeredFile.value;
  assert.equal(result.state, 'confirmed');
  const { libraryId, version } = result.file;
  assert.equal(registration.mock.calls[0][0].operationId, registered.mock.calls[0][0].id);
  assert.deepEqual((await client.workbookList()).filter(row => row.name === 'sample.csv').map(row => [row.libraryId, row.version]), [[libraryId, 1]]);
  assert.deepEqual(await client.workbookOpen(libraryId), await created.value);
  assert.equal(version, 1);
}

async function verifyDraft(panel: RetentionPanel) {
  const { replaced, rejected, initialMissing, editedBack, session, retained, host, names, prompt, attempts } = panel;
  if (replaced || rejected || initialMissing || editedBack) {
    assert.deepEqual([session.conversationPort.initial().files.length, retained.mock.calls.length], [0, 0]);
    assert.deepEqual([session.draft.read().files.length, host.querySelector('textarea')?.value], [names.length, prompt]);
    assert.equal(attempts.length, 1);
    return;
  }
  await verifyRetainedDraft(panel);
}

async function verifyRetainedDraft(panel: RetentionPanel) {
  const { mode, session, other, names, host, prompt, spreadsheet, registered, retained, textOnly, subscriptions, restricted, retry, view } = panel;
  assert.deepEqual(session.conversationPort.initial().files.map(file => file.name), names);
  const added = mode.endsWith(' added');
  assert.deepEqual(session.draft.read().files.map(file => file.name), added ? ['next.txt'] : []);
  assert.equal(host.querySelector('textarea')?.value, added ? prompt : mode === 'unidentified edited draft' ? 'A different question' : '');
  if (added) assertSendEnabled(panel);
  if (spreadsheet) assert.equal(session.conversationPort.initial().files[1]?.id, registered.mock.calls[0][0].id);
  assert.equal(retained.mock.calls.length, textOnly ? 0 : 1);
  assert.equal(subscriptions(), 1);
  if ((restricted || mode.endsWith('usage')) && !retry) {
    assert.equal(view.controller.canCompose, mode.endsWith('usage'));
    await assert.rejects(view.controller.stageAttachment({ name: 'blocked.txt', mediaType: 'text/plain', bytes: new Uint8Array([1]) }));
    await refresh(panel);
  }
  if (other) assert.deepEqual(other.conversationPort.initial().files, []);
}

async function prepareDraft(panel: RetentionPanel) {
  const { mode, initialMissing, show, account, prompt, textOnly, spreadsheet, session, names, staged, registered, create, operations } = panel;
  if (initialMissing) {
    if (mode === 'refreshed initial owner missing') await show();
    await unread(panel);
  } else {
    await show();
    await refresh(panel);
    assert.equal(account.getSnapshot().state, 'connected');
  }
  await editPrompt(panel, prompt);
  if (!textOnly) await attach(panel, 'note.txt', 'Synthetic note');
  if (spreadsheet) await attach(panel, 'sample.csv', 'Column\nSynthetic');
  assert.deepEqual(session.draft.read().files.map(file => file.name), names);
  assert.deepEqual([staged.mock.calls.length, registered.mock.calls.length, create.mock.calls.length], [0, 0, 0]);
  if (mode === 'direct unidentified') {
    await unread(panel);
    await assertBlockedSend(panel);
    assert.deepEqual([staged.mock.calls.length, registered.mock.calls.length, create.mock.calls.length], [0, 0, 0]);
    assert.deepEqual(operations, []);
    await refresh(panel);
  }
  if (mode === 'text usage Send') await unread(panel);
}

async function checkStagedOnly(panel: RetentionPanel) {
  const { relay, order, staged, attempts, operations, registered, create, save, session, names, retained } = panel;
  await relay.waitFor(() => order[0], 'the staged file');
  await refresh(panel, 'disabled');
  await releaseSend(panel);
  assert.equal(staged.mock.calls.length, 1);
  assert.deepEqual([attempts, operations], [[], []]);
  assert.deepEqual([registered.mock.calls.length, create.mock.calls.length, save.mock.calls.length], [0, 0, 0]);
  assert.deepEqual(session.draft.read().files.map(file => file.name), names);
  assert.equal(retained.mock.calls.length, 0);
}

async function sendAndVerify(panel: RetentionPanel) {
  const { mode, relay, host, attempts, operations, direct, unidentified } = panel;
  await prepareDraft(panel);
  assert.deepEqual([attempts, operations], [[], []]);
  await relay.press(() => host, /^Send message$/u);
  if (mode === 'disabled during staging') return checkStagedOnly(panel);
  if (direct) await settleDirect(panel);
  else await settleQueue(panel);
  if (unidentified) await recoverIdentity(panel);
  if (direct && unidentified) await visibleOutcome(panel);
  await verifyDraft(panel);
  await verifyStoredSend(panel);
}

export async function retainAttachment(world: ReturnType<typeof createRunJourneyWorld>, mode: RetentionMode) {
  const panel = await openRetentionPanel(world, mode);
  const { releaseRead, gate, root, snapshot, lifetime, host, subscriptions } = panel;
  try {
    await sendAndVerify(panel);
  } finally {
    releaseRead.resolve();
    gate.resolve();
    await act(async () => root.unmount());
    snapshot.mockRestore();
    lifetime.abort();
    host.remove();
  }
  assert.equal(subscriptions(), 0);
}
