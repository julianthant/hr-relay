// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { worksheetCapture } from '../../../../src/dashboard/state/worksheet-capture.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { replyText } from '../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js';
import { ChatGptAccountContext } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import type { AssistantFile } from '../../../../src/dashboard/surfaces/shell/assistant-panel-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import { spreadsheetChatRegistrationPort } from '../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-chat-registration-model.js';
import type { AssistantM1Request } from '../../../../src/models/dashboard/assistant.js';
import { assistantAccountPort } from '../../../support/fixtures/dashboard/assistant-story-fixtures.js';
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from '../../../support/fixtures/dashboard/fixture-chatgpt-account.js';
import { createRunJourneyWorld } from '../../../support/helpers/dashboard/run-journey-world.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

vi.mock('../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-import-client.js', async () => ({
  importSpreadsheetInWorker: (await import('../../../../src/rules/spreadsheets/workbook-io.js')).importWorkbook,
}));
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

async function openPanel(holdRegistration = false, delayFirstRead = false, holdSecond = false) {
  const relay = await world.open(), { client } = relay;
  await client.readProfileSession();
  assert.ok(typeof client.assistantModelPreference === 'function');
  assert.ok(typeof client.assistantHistory === 'function');
  assert.ok(typeof client.assistantHistoryWrite === 'function');
  assert.ok(typeof client.assistantConversation === 'function');
  assert.ok(typeof client.assistantChangeTurn === 'function');
  const conversation = client.assistantConversation.bind(client), change = client.assistantChangeTurn.bind(client);
  const { profileId } = await client.assistantModelPreference(), lifetime = new AbortController();
  const requests: AssistantM1Request[] = [], accepted: string[] = [], staged: string[] = [];
  const proof = Promise.withResolvers<void>(), reading = Promise.withResolvers<void>();
  const secondReady = Promise.withResolvers<void>(), acknowledge = Promise.withResolvers<void>();
  let retrying = false;
  const queries = {
    ...client,
    assistantHistory: client.assistantHistory.bind(client),
    assistantHistoryWrite: client.assistantHistoryWrite.bind(client),
    async assistantConversation(id, signal) {
      if (accepted.length === 1) {
        if (!retrying && !delayFirstRead) throw new Error('Readback unavailable');
        reading.resolve();
        await proof.promise;
      }
      return conversation(id, signal);
    },
    async assistantChangeTurn(operation, signal) {
      assert.ok(operation.operation === 'enqueue');
      requests.push(operation.request);
      const result = await change(operation, signal);
      if (result.state === 'updated') accepted.push(operation.request.messageId);
      if (requests.length === 1) throw new Error('Lost acknowledgement');
      if (holdSecond && requests.length === 2) {
        secondReady.resolve();
        await acknowledge.promise;
      }
      return result;
    },
    async assistantStageAttachment(...args) {
      assert.ok(typeof client.assistantStageAttachment === 'function');
      const result = await client.assistantStageAttachment(...args);
      if (result.state === 'staged') staged.push(result.attachment.id);
      return result;
    },
  } satisfies AssistantQueries;
  const history = await createAssistantHistory(queries, sessionStorage, profileId, lifetime.signal);
  const id = history.chats.selectedId?.();
  assert.ok(id);
  const create = vi.fn(client.workbookCreate.bind(client)), save = vi.fn(client.workbookSave.bind(client));
  const adapter = createSpreadsheetWiringAdapter({ ...client, workbookCreate: create, workbookSave: save });
  const registry = spreadsheetChatRegistrationPort(adapter), registration = vi.spyOn(registry, 'register');
  const session = createHubAssistantSession(id, adapter), sends = vi.spyOn(session.draft, 'runSend');
  const registered = vi.spyOn(session, 'register');
  const register = session.register.bind(session);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  if (holdRegistration) create.mockImplementationOnce(async workbook => {
    const result = await client.workbookCreate(workbook);
    started.resolve();
    await release.promise;
    return result;
  });
  function Panel() {
    const served = useAssistantController(queries, profileId, { history, chatId: id, readModels: false, shellMounted: false });
    return createElement(AssistantPanel, { served, draft: session.draft, conversationPort: session.conversationPort,
      onRegisterSpreadsheet: register, onAttachFile: file => file ? session.attach(file) : Promise.resolve(null) });
  }
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const account = assistantAccountPort(FIXTURE_CHATGPT_OCR_AVAILABLE.account);
  const show = (value = account) => act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value }, createElement(TooltipProvider, null, createElement(Panel)))));
  await show();
  async function close() {
    release.resolve();
    proof.resolve();
    acknowledge.resolve();
    await act(async () => root.unmount());
    lifetime.abort();
    host.remove();
  }
  async function verifyBooks(ids: string[]) {
    expect(registration.mock.calls.map(([request]) => request.operationId)).toEqual(ids);
    expect(create).toHaveBeenCalledTimes(ids.length);
    expect(save).not.toHaveBeenCalled();
    const saved: string[] = [];
    for (const [index, entry] of registration.mock.results.entries()) {
      const created = create.mock.results[index];
      assert.ok(entry.type === 'return' && created.type === 'return');
      const result = await entry.value;
      assert.ok(result.state === 'confirmed');
      const { libraryId, version } = result.file;
      expect(version).toBe(1);
      expect(await client.workbookOpen(libraryId)).toEqual(await created.value);
      saved.push(libraryId);
    }
    expect(new Set(saved).size).toBe(ids.length);
    expect((await client.workbookList()).filter(row => saved.includes(row.libraryId)).map(row => row.libraryId).sort()).toEqual(saved.sort());
  }
  async function stored() {
    const view = await conversation(session.conversationPort.initial().id);
    const files = [...view.messages, ...(view.turnQueue?.items ?? [])].flatMap(row => row.attachments.map(file => file.id));
    expect(files).toEqual(staged);
    const turns = view.messages.filter(row => row.kind === 'turn').map(row => [row.id, replyText(row.payload.parts)]);
    return [...turns, ...(view.turnQueue?.items ?? []).map(item => [item.messageId, item.message])];
  }
  async function attach(name: string) {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]');
    assert.ok(input);
    const source = new File([name.endsWith('.pdf') ? '%PDF-1.4' : 'Column\n' + name], name);
    Object.defineProperty(input, 'files', { configurable: true, value: [source] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    return relay.waitFor(() => session.draft.read().files.find(file => file.name === name), name);
  }
  async function send() {
    retrying = requests.length > 0;
    await relay.press(() => host, /^Send message$/u);
    const result = sends.mock.results.at(-1);
    assert.ok(result?.type === 'return');
    return { done: result.value };
  }
  return { relay, session, host, close, requests, accepted, staged, proof, reading, registered, verifyBooks, stored, send, attach, started, release, show, secondReady, acknowledge };
}

async function edit(host: HTMLElement, text: string) {
  const field = host.querySelector('textarea');
  assert.ok(field);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function overlap(scenario: string) {
  const pdf = scenario === 'replacement PDF', changed = scenario === 'different spreadsheet', edited = scenario === 'edited prompt with same spreadsheet';
  const second = pdf ? 'File this' : edited ? 'Check totals' : 'Read these';
  const first = pdf ? 'gone.pdf' : 'first.csv';
  return { pdf, changed, edited, first, second };
}

it.each(['partial', 'all', 'edit during proof', 'same files', 'replacement PDF', 'different spreadsheet', 'edited prompt with same spreadsheet'])(
  'admits only distinct Assistant sends during receipt reconciliation with %s', async scenario => {
    const panel = await openPanel();
    const { session, host, relay, requests, attach } = panel;
    const { pdf, changed, edited, first, second } = overlap(scenario);
    try {
      await edit(host, 'Read these');
      const original = [await attach(first)];
      if (!pdf && !changed) original.push(await attach('second.csv'));
      const initial = await panel.send();
      await act(async () => { await initial.done; });
      expect(host.textContent).toContain('It is unclear whether this finished');
      expect(host.textContent).toContain('Check before asking again.');
      expect(session.conversationPort.initial().files).toEqual([]);
      expect(requests).toHaveLength(1);
      if (scenario !== 'same files') await relay.press(() => host, /^Remove attachment (?:gone\.pdf|first\.csv)$/u);
      if (scenario === 'all') await relay.press(() => host, /^Remove attachment second\.csv$/u);
      const added = pdf || changed ? await attach(pdf ? 'new.pdf' : 'second.csv') : undefined;
      await edit(host, second);
      const retryFiles = session.draft.read().files;
      const retry = await panel.send();
      await panel.reading.promise;
      expect(host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.disabled).toBe(true);
      if (scenario === 'edit during proof') await edit(host, 'Next question');
      await act(async () => {
        panel.proof.resolve();
        await retry.done;
      });
      const next = scenario === 'edit during proof' ? 'Next question' : '';
      expect(host.querySelector('textarea')?.value).toBe(next);
      expect(session.draft.read().files).toEqual([]);
      expect(session.conversationPort.initial().files.map(file => file.id)).toEqual([...original, ...(added ? [added] : [])].map(file => file.id));
      const prompts = added || edited ? ['Read these', second] : ['Read these'];
      await verifySends(panel, { original, retryFiles, pdf, prompts, next });
    } finally { await panel.close(); }
  },
);

async function verifySends(panel: Awaited<ReturnType<typeof openPanel>>, { original, retryFiles, pdf, prompts, next }: {
  original: AssistantFile[]; retryFiles: readonly AssistantFile[]; pdf: boolean; prompts: string[]; next: string;
}) {
  const { requests, accepted, staged, host } = panel;
  const books = [...original, ...retryFiles].filter(file => file.workbook).map(file => file.id);
  expect(panel.registered.mock.calls.map(([file]) => file.id)).toEqual(books);
  await panel.verifyBooks([...new Set(books)]);
  expect(staged).toHaveLength(pdf ? 2 : 0);
  expect(requests.map(request => request.message)).toEqual(prompts);
  expect(requests.map(request => request.attachments)).toEqual(pdf ? staged.map(id => [id]) : prompts.map(() => undefined));
  expect(accepted).toEqual(requests.map(request => request.messageId));
  expect(new Set(accepted).size).toBe(prompts.length);
  expect(await panel.stored()).toEqual(prompts.map((text, index) => [accepted[index], text]));
  if (!next) await edit(host, 'Read these');
  const follow = await panel.send();
  await act(async () => { await follow.done; });
  expect(requests.map(request => request.message)).toEqual([...prompts, next || 'Read these']);
  expect(accepted).toEqual(requests.map(request => request.messageId));
  expect(await panel.stored()).toEqual(requests.map(request => [request.messageId, request.message]));
}

it('keeps a same-key panel busy and stops after a held registration loses its session', async () => {
  const panel = await openPanel(true);
  try {
    await edit(panel.host, 'Check these');
    const first = await panel.attach('first.csv');
    const other = await panel.attach('other.csv');
    const pending = await panel.send();
    await panel.started.promise;
    await panel.show(assistantAccountPort(FIXTURE_CHATGPT_OCR_AVAILABLE.account));
    const send = panel.host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
    assert.ok(send);
    expect(send.disabled).toBe(true);
    await act(async () => {
      send.click();
      panel.release.resolve();
      await pending.done;
    });
    expect(send.disabled).toBe(false);
    expect(panel.session.draft.read()).toMatchObject({ text: 'Check these', files: [first, other] });
    expect(panel.registered.mock.calls.map(([file]) => file.id)).toEqual([first.id]);
    await panel.verifyBooks([first.id]);
    expect(panel.session.conversationPort.initial().files).toEqual([]);
    expect(panel.requests).toEqual([]);
    expect(await panel.stored()).toEqual([]);
  } finally { await panel.close(); }
});

async function selectRow(row: string) {
  const scope = { kind: 'selected' as const, libraryId: 'fixture-library', sheetId: 'sheet-1', version: 3, rowIds: [row] };
  const key = JSON.stringify([scope.kind, scope.libraryId, scope.sheetId, scope.rowIds]);
  await act(async () => {
    worksheetCapture.publish({ key, label: '1 selected row in Roster 1, Fixture roster', scope });
  });
  return scope;
}

it.each(['before the next Send', 'during the next Send', 'after removing the next selection'])('keeps a different selected row when the first receipt arrives %s', async timing => {
  const early = timing === 'before the next Send';
  const removed = timing === 'after removing the next selection';
  const panel = await openPanel(false, early, !early);
  const { host, requests, accepted, session } = panel;
  try {
    const receipt = session.draft.receipt.bind(session.draft);
    const receipts = vi.spyOn(session.draft, 'receipt').mockImplementationOnce((...args) => {
      const receive = receipt(...args);
      return Object.assign(vi.fn(receive), receive);
    });
    const first = await selectRow('row-1');
    await edit(host, 'Read these');
    const initial = await panel.send();
    if (early) await panel.reading.promise;
    else {
      await act(async () => { await initial.done; });
      expect(host.textContent).toContain('It is unclear whether this finished');
    }
    const result = receipts.mock.results[0];
    assert.ok(result?.type === 'return');
    const firstReceipt = result.value;
    expect(firstReceipt).not.toHaveBeenCalled();
    expect(requests.map(request => request.worksheet)).toEqual([first]);
    const second = await selectRow('row-2');
    expect(host.querySelector('[data-worksheet-scope]')?.textContent).toContain('1 selected row');
    if (early) {
      await act(async () => {
        panel.proof.resolve();
        await initial.done;
      });
      expect(firstReceipt).toHaveBeenCalledTimes(1);
      expect(host.querySelector('textarea')?.value).toBe('Read these');
      expect(requests).toHaveLength(1);
    }
    const retry = await panel.send();
    if (!early) await panel.reading.promise;
    if (removed) {
      await panel.relay.press(() => host, /^Remove 1 selected row in Roster 1, Fixture roster$/u);
      expect(host.querySelector('[data-worksheet-scope]')).toBeNull();
    }
    if (!early) {
      await act(async () => {
        panel.proof.resolve();
        await panel.secondReady.promise;
      });
      expect(firstReceipt).toHaveBeenCalledTimes(1);
      expect(host.querySelector('textarea')?.value).toBe('Read these');
    }
    await act(async () => {
      panel.acknowledge.resolve();
      await retry.done;
    });
    expect(requests.map(request => request.worksheet)).toEqual([first, second]);
    expect(requests.map(request => request.message)).toEqual(['Read these', 'Read these']);
    expect(accepted).toEqual(requests.map(request => request.messageId));
    expect(new Set(accepted).size).toBe(2);
    expect(await panel.stored()).toEqual(accepted.map(id => [id, 'Read these']));
    expect(session.draft.read().files).toEqual([]);
    expect(panel.staged).toEqual([]);
    expect(panel.registered).not.toHaveBeenCalled();
    expect(host.querySelector('textarea')?.value).toBe(removed ? 'Read these' : '');
  } finally {
    await panel.close();
    worksheetCapture.publish(undefined);
  }
});
