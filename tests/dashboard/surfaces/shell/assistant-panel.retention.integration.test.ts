// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import { ERROR_CATALOG } from '../../../../src/models/failures/error-catalog.js';
import { replyText } from '../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js';
import { spreadsheetChatRegistrationPort } from '../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-chat-registration-model.js';
import { createRowStore, type AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { ChatGptAccountContext, type ChatGptAccountResource } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import type { AssistantAccessView } from '../../../../src/models/dashboard/chatgpt-account.js';
import type { AssistantM1Request } from '../../../../src/models/dashboard/assistant.js';
import { assistantAccountPort } from '../../../support/fixtures/dashboard/assistant-story-fixtures.js';
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from '../../../support/fixtures/dashboard/fixture-chatgpt-account.js';
import { commandBindingFixture } from '../../../support/helpers/dashboard/run-wiring-logs-harness.js';
import { createRunJourneyWorld } from '../../../support/helpers/dashboard/run-journey-world.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

vi.mock('../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-import-client.js', async () => ({
  importSpreadsheetInWorker: (await import('../../../../src/rules/spreadsheets/workbook-io.js')).importWorkbook,
}));
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

async function openChat() {
  const relay = await world.open(), { client } = relay;
  await client.readProfileSession();
  assert.ok(client.assistantModelPreference && client.assistantHistory && client.assistantConversation && client.assistantHistoryWrite && client.assistantChangeTurn);
  const { profileId } = await client.assistantModelPreference(), lifetime = new AbortController();
  const history = await createAssistantHistory({
    assistantHistory: client.assistantHistory.bind(client),
    assistantConversation: client.assistantConversation.bind(client),
    assistantHistoryWrite: client.assistantHistoryWrite.bind(client),
  }, sessionStorage, profileId, lifetime.signal);
  const chatId = history.chats.selectedId?.();
  assert.ok(chatId);
  return { relay, client, profileId, lifetime, history, chatId, change: client.assistantChangeTurn.bind(client), conversation: client.assistantConversation.bind(client) };
}

function textScenario(mode: string) {
  const files = ['pushed unidentified removed', 'pushed unidentified partial', 'pushed unidentified added'];
  return mode.startsWith('text usage') || mode.includes('initial owner missing') || mode.endsWith('text') || mode.startsWith('pushed unidentified') && !files.includes(mode);
}
function scenario(mode: string) {
  const retry = mode.endsWith('Retry'), direct = retry || mode.startsWith('direct');
  const restricted = mode.includes('quota') || mode.endsWith('disabled');
  const replaced = mode.endsWith('replacement') || mode.endsWith('aborted history');
  const rejected = mode === 'direct refusal' || mode === 'direct uncertain';
  const spreadsheet = mode === 'late verified files' || mode.includes('unidentified') || mode.endsWith('usage') || mode.includes('disabled') || mode === 'wrapped replacement';
  return { retry, direct, restricted, replaced, rejected, spreadsheet };
}

it.each([
  'remount', 'refresh', 'switch', 'aborted history', 'late readback', 'explicit Retry', 'refresh before Retry',
  'held quota', 'late quota', 'actor replacement', 'direct refresh', 'direct quota', 'direct lost response', 'quota before Retry',
  'held usage', 'late usage', 'pushed usage', 'held disabled', 'late disabled', 'email replacement', 'port replacement', 'wrapped replacement',
  'key replacement', 'unidentified session replacement', 'unidentified edited draft',
  'held unidentified', 'late unidentified', 'unidentified replacement', 'unidentified aborted history', 'direct unidentified',
  'crossed usage', 'text usage Send', 'file usage before Retry', 'text usage before Retry', 'disabled before Retry',
  'pushed unidentified text', 'pushed unidentified removed', 'pushed unidentified edited', 'pushed unidentified replacement',
  'initial owner missing', 'late initial owner missing', 'late unidentified text', 'late unidentified edited text',
  'pushed unidentified before proof', 'refreshed initial owner missing',
  'late verified text', 'late verified files', 'pushed unidentified partial', 'pushed unidentified added',
  'mode replacement', 'direct mode replacement', 'direct pushed', 'direct pushed unidentified', 'direct refusal', 'direct uncertain', 'disabled during staging',
] as const)('retains the stored attachment once after %s', async mode => {
  const { relay, client, profileId, lifetime, history, chatId, change, conversation } = await openChat();
  const { retry, direct, restricted, replaced, rejected, spreadsheet: withWorkbook } = scenario(mode);
  const initialMissing = mode.includes('initial owner missing'), pushedFinal = mode.startsWith('pushed unidentified');
  const editedBack = mode === 'pushed unidentified edited' || mode === 'late unidentified edited text';
  const textOnly = textScenario(mode), spreadsheet = !textOnly && withWorkbook;
  const crossed = mode === 'crossed usage', unidentified = mode.includes('unidentified');
  const names = textOnly ? [] : spreadsheet ? ['note.txt', 'sample.csv'] : ['note.txt'];
  const create = vi.fn(client.workbookCreate.bind(client)), save = vi.fn(client.workbookSave.bind(client));
  const adapter = createSpreadsheetWiringAdapter({ ...client, workbookCreate: create, workbookSave: save });
  const registration = vi.spyOn(spreadsheetChatRegistrationPort(adapter), 'register');
  const session = createHubAssistantSession(chatId, adapter, { retainedDraft: history.draft(chatId) });
  const other = mode === 'switch' ? createHubAssistantSession((await history.chats.create()).id, adapter) : undefined;
  if (other) await history.chats.select?.(chatId);
  assert.ok(FIXTURE_CHATGPT_OCR_AVAILABLE.account.state === 'connected');
  const connected = FIXTURE_CHATGPT_OCR_AVAILABLE.account;
  let resource: ChatGptAccountResource = { state: 'loaded', account: connected };
  let key: AssistantAccessView | undefined = mode === 'key replacement' || mode.endsWith('mode replacement') ? { mode: 'api-key' as const, apiKeyAvailable: true } : undefined;
  const account = { ...assistantAccountPort(connected), getResource: () => resource, getAssistantAccess: () => key };
  let port: ReturnType<typeof assistantAccountPort> = account;
  const snapshot = vi.spyOn(account, 'getSnapshot');
  const { binding } = commandBindingFixture(), rows = createRowStore();
  let commands = { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, rows } } };
  assert.ok(client.assistantStageAttachment);
  const staged = vi.fn(client.assistantStageAttachment.bind(client)), registered = vi.spyOn(session, 'register');
  const operations: string[] = [], stored: string[] = [];
  const gate = Promise.withResolvers<void>(), attempts: AssistantM1Request[] = [], order: string[] = [];
  function attempt(request: AssistantM1Request) {
    order.push('request');
    attempts.push(request);
  }
  const observed = vi.spyOn(history, 'observe'), sends = vi.spyOn(session.draft, 'runSend');
  const retained = vi.spyOn(session.conversationPort, 'retain');
  let subscriptions = 0;
  const subscribe = session.conversationPort.subscribe;
  if (subscribe !== undefined) vi.spyOn(session.conversationPort, 'subscribe').mockImplementation(listener => {
    subscriptions++;
    const stop = subscribe(listener);
    return () => {
      subscriptions--;
      stop();
    };
  });
  let unavailable = mode.startsWith('late');
  let refusal: string | undefined, directSignal: AbortSignal | undefined;
  const releaseRead = Promise.withResolvers<void>(), heldView = Promise.withResolvers<Awaited<ReturnType<typeof conversation>>>();
  let failedReads = 0, pushed = false;
  const queries: AssistantQueries = {
    ...client,
    async assistantStageAttachment(...args) {
      const result = await staged(...args);
      order.push('staged');
      if (mode === 'disabled during staging') await gate.promise;
      return result;
    },
    async assistantRespond(request, signal) {
      directSignal = signal;
      attempt(request);
      if (retry && attempts.length === 1) throw new Error('Connection lost before delivery');
      if (rejected) await history.local(chatId, 'Concurrent local entry');
      const result = await client.assistantRespond(request, signal);
      if (result.kind === 'result' && result.result.state === 'no-reply' && result.result.turn === null) refusal = result.result.reason;
      if (result.receipt) stored.push(result.receipt.messageId);
      if (!retry) await gate.promise;
      if (mode === 'direct uncertain') throw new Error('Delivery unknown');
      if (mode === 'direct lost response') throw new Error('Response lost after acceptance');
      return result;
    },
    async assistantConversation(id, signal) {
      if (unavailable || pushed) {
        failedReads++;
        throw new Error('Readback unavailable');
      }
      if (crossed && stored.length) {
        const view = await conversation(id, signal);
        heldView.resolve(view);
        await releaseRead.promise;
        return view;
      }
      return conversation(id, signal);
    },
    async assistantChangeTurn(operation, signal) {
      operations.push(operation.operation);
      if (operation.operation === 'enqueue') attempt(operation.request);
      const result = await change(operation, signal);
      if (operation.operation === 'enqueue' && result.state === 'updated') stored.push(operation.request.messageId);
      await gate.promise;
      if (unavailable || crossed || mode === 'pushed usage') throw new Error('Acknowledgement lost');
      return result;
    },
  };
  if (direct) delete queries.assistantChangeTurn;
  let turn: string | undefined;
  let controller!: ReturnType<typeof useAssistantController>;
  function Harness({ current, version, open }: { current: typeof session; version: number; open: boolean }) {
    const id = current.conversationPort.initial().id;
    const withCommands = mode.startsWith('direct pushed') || mode === 'actor replacement' || crossed || pushedFinal || mode === 'pushed usage';
    const served = useAssistantController(queries, profileId, { history, chatId: id, readModels: open, commands: withCommands ? commands : undefined });
    controller = served;
    turn = served.state.turn.state;
    return createElement(AssistantPanel, { key: id + version, served, draft: current.draft,
      conversationPort: current.conversationPort, onRegisterSpreadsheet: async file => {
        await current.register(file);
        order.push('registered');
      }, onAttachFile: file => file ? current.attach(file) : Promise.resolve(null) });
  }
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const show = (current = session, version = 1, open = false) => act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: port },
    createElement(TooltipProvider, null, createElement(Harness, { current, version, open })))));
  async function refresh(planUsage: 'enabled' | 'limit-reached' | 'disabled' = 'enabled') {
    const before = account.getSnapshot();
    resource = { state: 'loaded', account: { ...connected, planUsage } };
    snapshot.mockReturnValue({ ...connected, planUsage });
    await show();
    assert.notEqual(account.getSnapshot(), before);
    assert.equal(account.getSnapshot().state, 'connected');
    assert.equal(controller.canCompose, planUsage === 'enabled');
  }
  async function unread(email = connected.email) {
    const code = 'CHATGPT_USAGE_UNAVAILABLE' as const, message = ERROR_CATALOG[code].text;
    const held = unidentified || textOnly || mode.includes('before Retry')
      ? { state: 'unavailable' as const, code, message } : { ...connected, email };
    resource = { state: 'failed', code, account: held };
    snapshot.mockReturnValue({ state: 'unavailable', code, account: held, message });
    await show();
    assert.equal(controller.canCompose, true);
  }
  async function switchChats() {
    if (!other) return;
    const id = other.conversationPort.initial().id;
    await history.chats.select?.(id);
    await show(other);
    assert.equal(subscriptions, 0);
    assert.equal(history.chats.selectedId?.(), id);
    assert.equal(host.querySelector('textarea')?.value, '');
    await history.refresh(chatId);
    await history.chats.select?.(chatId);
    await show();
    assert.equal(history.chats.selectedId?.(), chatId);
  }
  async function changeHeldAccount() {
    if (key) {
      key = mode.endsWith('mode replacement') ? { mode: 'subscription', apiKeyAvailable: true } : { ...key };
      await show();
    }
    if (mode === 'pushed unidentified before proof') await unread();
    if (pushedFinal) await verifyPush();
    if (initialMissing) await refresh();
    if (unidentified && !unavailable && mode !== 'pushed unidentified before proof') await unread();
    await changePlan();
    await replaceOwner();
  }
  async function verifyPush() {
    const revision = controller.state.turnQueue?.revision;
    await pushConversation();
    assert.ok(revision !== undefined && controller.state.turnQueue && controller.state.turnQueue.revision > revision);
  }
  async function changePlan() {
    if (mode === 'refresh') await refresh();
    if (mode === 'held quota') await refresh('limit-reached');
    if (mode === 'held disabled') await refresh('disabled');
    if (mode === 'held usage' || mode === 'wrapped replacement' || mode === 'pushed usage') await unread();
    if (mode === 'wrapped replacement') await unread('replacement@example.test');
  }
  async function replaceOwner() {
    if (mode === 'email replacement') {
      snapshot.mockReturnValue({ ...connected, email: 'replacement@example.test' });
      await show();
    }
    if (mode === 'port replacement') {
      port = assistantAccountPort(connected);
      await show();
    }
    if (mode === 'pushed usage' || crossed) await pushConversation();
    if (mode === 'actor replacement') {
      commands = { ...commands, scope: { ...binding.scope, actorId: 'replacement' } };
      await show();
    }
  }
  async function pushConversation() {
    observed.mockClear();
    await act(async () => {
      rows.apply([{ model: 'assistant', key: 'chats', value: { state: 'available', value: {
        serverId: crypto.randomUUID(), change: 1, chats: [{ id: chatId, change: 1 }],
      } } }]);
    });
    const view = crossed ? await heldView.promise : await relay.waitFor(() => observed.mock.calls[0]?.[0], 'the pushed conversation');
    assert.ok(view.messages.some(row => row.id === stored[0]));
    assert.equal(view.turnQueue?.activeId, null);
    assert.equal(view.turnQueue?.items.length, 0);
    pushed = true;
    if (crossed) {
      const messages = controller.state.messages;
      await unread();
      await act(async () => { releaseRead.resolve(); });
      assert.deepEqual(controller.state.messages, messages);
      assert.equal(observed.mock.calls.length, 0);
    }
  }
  async function releaseSend() {
    const sending = sends.mock.results[0];
    assert.ok(sending?.type === 'return');
    await act(async () => {
      gate.resolve();
      await sending.value;
    });
  }
  async function settleQueue() {
    await relay.waitFor(() => stored[0], 'a confirmed queue write');
    await changeHeldAccount();
    await switchChats();
    if (mode === 'remount' || mode === 'held quota') await show(session, 2);
    assert.equal(session.conversationPort.initial().files.length, 0);
    assert.equal(host.querySelector('textarea')?.value, 'Read this note');
    if (mode === 'aborted history') lifetime.abort();
    await releaseSend();
    if (pushedFinal || crossed) assert.ok(failedReads > 0);
    if (crossed) assert.equal(observed.mock.calls.length, 0);
    if (unavailable) await proveLateSend();
  }
  async function proveLateSend() {
    assert.equal(attempts.length, 1);
    assert.equal(session.conversationPort.initial().files.length, 0);
    assert.equal(session.draft.read().files.length, names.length);
    if (mode === 'late usage' || unidentified) await unread();
    if (mode === 'late disabled') await refresh('disabled');
    if (mode === 'late quota') await refresh('limit-reached');
    if (editedBack) {
      await editPrompt('Another question');
      await editPrompt('Read this note');
    }
    unavailable = false;
    observed.mockClear();
    const retryOnProof = mode === 'late unidentified text' || mode.startsWith('late verified');
    let resubmitted = false;
    const stop = session.draft.subscribe(() => {
      if (!retryOnProof || resubmitted) return;
      const form = host.querySelector<HTMLFormElement>('form[aria-label="Message composer"]');
      assert.ok(form);
      resubmitted = true;
      form.requestSubmit();
    });
    try {
      if (retryOnProof) assertSendEnabled();
      await show(session, 1, true);
      await relay.waitFor(() => observed.mock.calls[0], 'the follow-up conversation read');
      if (retryOnProof) {
        assert.equal(resubmitted, true);
        assert.equal(sends.mock.calls.length, 1);
        assert.equal(attempts.length, 1);
      }
    } finally {
      stop();
    }
  }
  async function settleDirect() {
    if (retry) return retryFailedTurn();
    if (rejected) await relay.waitFor(() => refusal, 'the pre-acceptance refusal');
    else await relay.waitFor(() => stored[0], 'the accepted direct message');
    assert.equal(turn, 'waiting');
    assert.equal(session.conversationPort.initial().files.length, 0);
    const messages = controller.state.messages;
    if (mode === 'direct pushed') await pushConversation();
    if (mode === 'direct mode replacement') await changeHeldAccount();
    else if (unidentified) await unread();
    else await refresh(restricted ? 'limit-reached' : 'enabled');
    if (mode === 'direct pushed unidentified') await pushConversation();
    assert.equal(directSignal?.aborted, mode === 'direct mode replacement');
    await act(async () => { gate.resolve(); });
    await relay.waitFor(() => turn !== 'waiting' ? true : undefined, 'the direct receipt');
    assert.equal(turn, mode === 'direct uncertain' || mode === 'direct mode replacement' ? 'unknown' : 'idle');
    assert.deepEqual(controller.state.messages, messages);
  }
  async function retryFailedTurn() {
    await relay.waitFor(() => turn === 'failed' ? true : undefined, 'the failed direct turn');
    assert.equal(attempts.length, 1);
    assert.equal(session.draft.read().files.length, names.length);
    assert.equal(session.conversationPort.initial().files.length, 0);
    if (mode === 'refresh before Retry') await refresh();
    const previous = controller;
    if (mode.includes('usage before Retry')) await unread();
    if (mode === 'quota before Retry' || mode === 'disabled before Retry' || mode === 'file usage before Retry') {
      if (mode !== 'file usage before Retry') await refresh(mode === 'disabled before Retry' ? 'disabled' : 'limit-reached');
      assert.ok(!host.querySelector('button[aria-label="Retry"]'));
      await assertBlockedSend();
      const file = { name: 'quota.txt', bytes: new Uint8Array([1]), mediaType: 'text/plain' };
      await assert.rejects(previous.stageAttachment(file));
      await assert.rejects(controller.stageAttachment(file));
      await act(async () => {
        previous.onAction({ type: 'retry' });
        controller.onAction({ type: 'retry' });
      });
      assert.equal(attempts.length, 1);
      await refresh();
    }
    assert.equal(turn, 'failed');
    await relay.press(() => host, /^Retry$/u);
    await relay.waitFor(() => attempts.length === 2 && turn !== 'waiting' ? true : undefined, 'the completed retry');
    assert.equal(turn, 'idle');
    assert.deepEqual(attempts[1], attempts[0]);
    if (textOnly) {
      assert.equal(host.querySelector('textarea')?.value, 'Read this note');
      await assertBlockedSend();
      await refresh();
    }
  }
  async function assertBlockedSend() {
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
    assert.ok(button?.form);
    assert.equal(button.disabled, true);
    const count = sends.mock.calls.length;
    await act(async () => {
      button.click();
      button.form?.requestSubmit();
    });
    assert.equal(sends.mock.calls.length, count);
  }
  async function recoverIdentity() {
    assert.equal(retained.mock.calls.length, 0);
    assert.equal(host.querySelector('textarea')?.value, 'Read this note');
    assert.deepEqual(session.draft.read().files.map(file => file.name), names);
    if (mode === 'late unidentified edited text') assertSendEnabled();
    else await assertBlockedSend();
    await changeHeldFiles();
    if (pushedFinal) await checkHold();
    assert.equal(attempts.length, 1);
    await recoverOwner();
    if (mode === 'pushed unidentified partial' || mode === 'pushed unidentified added') await show(session, 2);
  }
  async function changeHeldFiles() {
    if (!pushedFinal || textOnly) return;
    await relay.press(() => host, /^Remove attachment note\.txt$/u);
    if (mode !== 'pushed unidentified removed') {
      assert.deepEqual(session.draft.read().files.map(file => file.name), ['sample.csv']);
      if (mode === 'pushed unidentified added') await attach('next.txt', 'Next question');
    } else {
      await relay.press(() => host, /^Remove attachment sample\.csv$/u);
      assert.deepEqual(session.draft.read().files, []);
      await assertBlockedSend();
    }
  }
  async function checkHold() {
    await assertBlockedSend();
    assert.equal(sends.mock.calls.length, 1);
    assert.equal(controller.queue?.unresolved(), undefined);
  }
  async function recoverOwner() {
    if (mode === 'unidentified aborted history') lifetime.abort();
    if (mode === 'unidentified session replacement') controller.forgetSession(chatId);
    if (mode === 'unidentified edited draft') await editPrompt('A different question');
    if (mode === 'pushed unidentified edited') {
      await editPrompt('A different question');
      await editPrompt('Read this note');
      assertSendEnabled();
    }
    if (mode === 'unidentified replacement' || mode === 'pushed unidentified replacement') {
      const replacement = { ...connected, email: 'replacement@example.test' };
      resource = { state: 'loaded', account: replacement };
      snapshot.mockReturnValue(replacement);
      await show();
      if (pushedFinal) await checkHold();
    }
    await refresh();
    await refresh();
  }
  async function editPrompt(text: string) {
    const box = host.querySelector('textarea');
    assert.ok(box);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  function assertSendEnabled() {
    assert.equal(host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.disabled, false);
  }
  async function checkResubmit() {
    if (initialMissing || mode === 'pushed unidentified replacement') {
      assert.equal(host.querySelector('textarea')?.value, 'Read this note');
      await assertBlockedSend();
      await editPrompt('A different question');
      assertSendEnabled();
    } else if (editedBack || mode === 'pushed unidentified added') {
      assert.equal(host.querySelector('textarea')?.value, 'Read this note');
      assertSendEnabled();
    } else if (!replaced && !rejected && mode !== 'unidentified edited draft') {
      const send = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
      const form = host.querySelector<HTMLFormElement>('form[aria-label="Message composer"]');
      assert.ok(form);
      await act(async () => {
        if (send) send.click();
        else form.requestSubmit();
      });
    }
  }
  async function verifyStoredSend() {
    await checkResubmit();
    assert.equal(sends.mock.calls.length, 1);
    const count = spreadsheet ? 1 : 0;
    assert.deepEqual([staged, registered, create, save, registration].map(spy => spy.mock.calls.length), [textOnly ? 0 : 1, count, count, 0, count]);
    if (spreadsheet) {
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
    assert.deepEqual(operations, direct ? [] : ['enqueue']);
    assert.equal(attempts.length, retry ? 2 : 1);
    assert.deepEqual(order, [...(textOnly ? [] : ['staged']), ...(spreadsheet ? ['registered'] : []), ...attempts.map(() => 'request')]);
    await verifyConversation();
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writeAttempts(), []);
  }
  async function verifyConversation() {
    const [request] = attempts;
    assert.ok(request);
    if (textOnly) assert.equal(request.attachments, undefined);
    else assert.ok(request.attachments?.length === 1);
    assert.deepEqual([request.conversationId, request.message], [chatId, 'Read this note']);
    const view = await conversation(chatId), queued = view.turnQueue?.items ?? [];
    const matching = [...view.messages.filter(row => row.id === request.messageId), ...queued.filter(row => row.messageId === request.messageId)];
    const associations = [...view.messages, ...queued].flatMap(row => row.attachments);
    if (rejected) {
      assert.equal(view.messages.filter(row => row.kind === 'turn').length + queued.length, 0);
      assert.equal(refusal, 'ASSISTANT_CONVERSATION_STALE');
      assert.deepEqual(stored, []);
      assert.deepEqual(matching, []);
      assert.deepEqual(associations, []);
      return;
    }
    assert.deepEqual(stored, [request.messageId]);
    const expected = textOnly ? [] : [{ id: request.attachments?.[0], name: 'note.txt' }];
    const turns = view.messages.filter(row => row.kind === 'turn').map(row => [row.id, replyText(row.payload.parts)]);
    assert.deepEqual([...turns, ...queued.map(row => [row.messageId, row.message])], [[request.messageId, 'Read this note']]);
    assert.deepEqual(view.messages.flatMap(row => row.attachments), queued.length ? [] : expected);
    assert.deepEqual(associations, expected);
    assert.deepEqual(matching.map(row => row.attachments), [expected]);
  }
  async function verifyDraft() {
    if (replaced || rejected || initialMissing || editedBack) {
      assert.equal(session.conversationPort.initial().files.length, 0);
      assert.equal(retained.mock.calls.length, 0);
      assert.equal(session.draft.read().files.length, names.length);
      assert.equal(host.querySelector('textarea')?.value, 'Read this note');
      assert.equal(attempts.length, 1);
      return;
    }
    assert.deepEqual(session.conversationPort.initial().files.map(file => file.name), names);
    const added = mode === 'pushed unidentified added';
    assert.deepEqual(session.draft.read().files.map(file => file.name), added ? ['next.txt'] : []);
    assert.equal(host.querySelector('textarea')?.value, added ? 'Read this note' : mode === 'unidentified edited draft' ? 'A different question' : '');
    if (added) assertSendEnabled();
    if (spreadsheet) assert.equal(session.conversationPort.initial().files[1]?.id, registered.mock.calls[0][0].id);
    assert.equal(retained.mock.calls.length, textOnly ? 0 : 1);
    assert.equal(subscriptions, 1);
    if ((restricted || mode.endsWith('usage')) && !retry) {
      assert.equal(controller.canCompose, mode.endsWith('usage'));
      await assert.rejects(controller.stageAttachment({ name: 'blocked.txt', mediaType: 'text/plain', bytes: new Uint8Array([1]) }));
      await refresh();
    }
    if (other) assert.deepEqual(other.conversationPort.initial().files, []);
  }
  async function attach(name: string, data: string) {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]');
    assert.ok(input);
    Object.defineProperty(input, 'files', { configurable: true, value: [new File([data], name)] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    await relay.waitFor(() => session.draft.read().files.find(file => file.name === name), name);
  }
  async function prepareDraft() {
    if (initialMissing) {
      if (mode === 'refreshed initial owner missing') await show();
      await unread();
    } else {
      await show();
      await refresh();
      assert.equal(account.getSnapshot().state, 'connected');
    }
    await editPrompt('Read this note');
    if (!textOnly) await attach('note.txt', 'Synthetic note');
    if (spreadsheet) await attach('sample.csv', 'Column\nSynthetic');
    assert.deepEqual(session.draft.read().files.map(file => file.name), names);
    assert.deepEqual([staged.mock.calls.length, registered.mock.calls.length, create.mock.calls.length], [0, 0, 0]);
    if (mode === 'direct unidentified') {
      await unread();
      await assertBlockedSend();
      assert.deepEqual([staged.mock.calls.length, registered.mock.calls.length, create.mock.calls.length], [0, 0, 0]);
      assert.deepEqual(operations, []);
      await refresh();
    }
    if (mode === 'text usage Send') await unread();
  }
  try {
    await prepareDraft();
    assert.equal(attempts.length, 0);
    assert.deepEqual(operations, []);
    await relay.press(() => host, /^Send message$/u);
    if (mode === 'disabled during staging') {
      await relay.waitFor(() => order[0], 'the staged file');
      await refresh('disabled');
      await releaseSend();
      assert.equal(staged.mock.calls.length, 1);
      assert.deepEqual(attempts, []);
      assert.deepEqual(operations, []);
      assert.deepEqual([registered.mock.calls.length, create.mock.calls.length, save.mock.calls.length], [0, 0, 0]);
      assert.deepEqual(session.draft.read().files.map(file => file.name), names);
      assert.equal(retained.mock.calls.length, 0);
      return;
    }
    if (direct) await settleDirect();
    else await settleQueue();
    if (unidentified) await recoverIdentity();
    await verifyDraft();
    await verifyStoredSend();
  } finally {
    releaseRead.resolve();
    gate.resolve();
    await act(async () => root.unmount());
    snapshot.mockRestore();
    lifetime.abort();
    host.remove();
  }
  assert.equal(subscriptions, 0);
});
