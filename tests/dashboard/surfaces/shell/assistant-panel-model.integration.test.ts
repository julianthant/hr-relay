// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import {
  ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, ASSISTANT_FAILURES, ASSISTANT_MODEL_COMMAND,
  type AssistantM1Request, type AssistantStageResult, type AssistantTurnOperation,
} from '../../../../src/models/dashboard/assistant.js';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAssistantPanel, type AssistantPorts, type AssistantFile } from '../../../../src/dashboard/surfaces/shell/assistant-panel-model.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { ASSISTANT_UNKNOWN_NOTICE } from '../../../../src/dashboard/surfaces/assistant/assistant-model.js';
import type { FileProblem } from '../../../../src/dashboard/surfaces/shell/assistant-file-model.js';
import { ComposerInput } from '../../../../src/dashboard/surfaces/shell/composer-input.js';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { useComposer } from '../../../../src/dashboard/surfaces/shell/composer-model.js';
import { createRunJourneyWorld } from '../../../support/helpers/dashboard/run-journey-world.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
let root: Root | undefined;
let host: HTMLDivElement;
let model: ReturnType<typeof useAssistantPanel>;
let composer: ReturnType<typeof useComposer>;
const file: AssistantFile = { id: 'people', name: 'People.csv', status: 'Attached', workbook: { name: 'People.csv', themes: {}, hasFormulas: false, sheets: [{ id: 'people', name: 'People', width: 2, hidden: [], rows: [
  { id: 'header', cells: [{ value: 'Name' }, { value: 'Hire date' }] },
  { id: 'one', cells: [{ value: 'Morgan Vega' }, { value: '2026-10-19' }] },
] }] } };
const conversationPort = { initial: () => ({ id: 'chat', title: 'New chat', files: [] }) };
const NOT_SENT = { tone: 'warning', title: 'Message not sent' };
afterEach(async () => { await act(async () => { root?.unmount(); }); host?.remove(); root = undefined; });
it('blocks every setup attachment before panel registration and both local file ports', async () => {
  const toast = vi.fn(() => 'toast');
  let controller!: ReturnType<typeof useAssistantController>, registrations = 0, attachments = 0, requests = 0;
  const ports: AssistantPorts = { async onRegisterSpreadsheet() { registrations++; },
    async onAttachFile() { attachments++; return file; } };
  const client = resultClient({ async assistantRespond(): Promise<ScriptedReply> { requests++; return { state: 'answered', text: 'Unexpected' }; } });
  function Harness() {
    controller = useAssistantController(client, 'profile', { shellMounted: false, toast });
    model = useAssistantPanel({ conversationPort, ports, served: controller });
    return null;
  }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(Harness)));
  for (const text of [ASSISTANT_MODEL_COMMAND]) {
    await act(async () => controller.onAction({ type: "edit", value: text }));
    await act(async () => {
      await expect(model.attachFile(new File(['fixture'], 'fixture.txt'))).rejects.toThrow('text only');
      expect(await model.send({ text, files: [file], model: 'ignored', effort: 'ignored', approvalMode: 'ask' })).toBe('stopped');
    });
    expect(toast).toHaveBeenLastCalledWith(NOT_SENT);
    expect(model.error).toBe('Assistant setup commands accept text only. Remove attachments before sending.');
  }
  expect(registrations).toBe(0); expect(attachments).toBe(0); expect(requests).toBe(0);
  await act(async () => controller.onAction({ type: "edit", value: 'ordinary attachment' }));
  await act(async () => { expect(await model.attachFile()).toBe(file); });
  expect(attachments).toBe(1);
});
describe('assistant attachments', () => {
  const sendValue = (text: string, files: readonly AssistantFile[]) => ({ text, files, model: 'ignored', effort: 'ignored', approvalMode: 'ask' as const });
  const upload = (name: string, bytes = 'fixture', size = bytes.length) => ({ name, size, async arrayBuffer() { return new TextEncoder().encode(bytes).buffer; } }) as unknown as File;
  const toast = vi.fn(() => 'toast');
  async function mountServed(client: ReturnType<typeof resultClient>, ports: AssistantPorts = { async onAttachFile(picked) { return { id: crypto.randomUUID(), name: picked!.name, status: 'Attached' }; } }) {
    let controller!: ReturnType<typeof useAssistantController>;
    function Harness() {
      controller = useAssistantController(client, 'profile', { shellMounted: false, toast });
      model = useAssistantPanel({ conversationPort, ports, served: controller });
      return null;
    }
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => root?.render(createElement(Harness)));
    return () => controller;
  }
  function recordingClient(stage: (name: string) => Promise<AssistantStageResult>) {
    const staged: { conversationId: string; name: string; mediaType: string; bytes: number }[] = [], requests: AssistantM1Request[] = [];
    const client = resultClient({
      async assistantStageAttachment(conversationId: string, picked: Readonly<{ name: string; mediaType: string; bytes: Uint8Array }>) { staged.push({ conversationId, name: picked.name, mediaType: picked.mediaType, bytes: picked.bytes.byteLength }); return stage(picked.name); },
      async assistantRespond(request: AssistantM1Request): Promise<ScriptedReply> { requests.push(request); return { state: 'answered', text: 'Read it' }; },
    });
    return { client, staged, requests };
  }
  const stagedResult = (name: string, byteLength: number, mediaType: Extract<AssistantStageResult, { state: 'staged' }>['attachment']['mediaType'] = 'application/pdf'): AssistantStageResult =>
    ({ state: 'staged', attachment: { id: crypto.randomUUID(), mediaType, name, byteLength, expiresAt: '2099-01-01T00:00:00.000Z' } });
  async function attach(source: File): Promise<AssistantFile> {
    let attached: AssistantFile | null = null;
    await act(async () => { attached = await model.attachFile(source); });
    if (attached === null) throw new Error('Missing attached file');
    return attached;
  }
  it('marks a message whose refused file never became an attachment', async () => {
    const { client, staged, requests } = recordingClient(async name => stagedResult(name, 8));
    await mountServed(client);
    await act(async () => { expect(await model.send({ ...sendValue('yes', []), fileLeftOut: true })).toBe('waiting'); });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(staged).toEqual([]);
    expect(requests[0]).toMatchObject({ message: 'yes', attachmentsLeftOut: true });
  });
  it('uploads a PDF only when Send is pressed and names the uploaded id in the request', async () => {
    const ids: string[] = [];
    const { client, staged, requests } = recordingClient(async name => {
      const result = stagedResult(name, 8);
      assert.ok(result.state === 'staged');
      ids.push(result.attachment.id);
      return result;
    });
    const controller = await mountServed(client);
    const attached = await attach(upload('report.pdf', '%PDF-1.4'));
    expect(staged).toEqual([]);
    expect(attached).toMatchObject({ name: 'report.pdf', stage: { state: 'ready' } });
    await act(async () => controller().onAction({ type: 'edit', value: 'Check this file' }));
    await act(async () => { await model.send({ ...sendValue('Check this file', [attached]), approvalMode: 'full-access' }); });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(staged).toEqual([{ conversationId: requests[0].conversationId, name: 'report.pdf', mediaType: 'application/pdf', bytes: 8 }]);
    expect(requests[0].attachments).toEqual(ids);
    expect(requests[0].approvalMode).toBe('full-access');
  });
  const failing = (name: string, error: string) => {
    const source = upload(name, '%PDF-1.4');
    source.arrayBuffer = async () => { throw new DOMException('The file could not be read.', error); };
    return source;
  };
  it.each([true, false])('stops a message with a missing file, with another attachment: %s', async withOther => {
    const { client, staged, requests } = recordingClient(async name => stagedResult(name, 8));
    const controller = await mountServed(client);
    const kept = withOther ? [await attach(upload('kept.pdf', '%PDF-1.4'))] : [];
    const gone = await attach(failing('gone.pdf', 'NotFoundError'));
    expect(model.error).toBeNull();
    toast.mockClear();
    await act(async () => { expect(await model.send(sendValue('Check these files', [...kept, gone]))).toBe('stopped'); });
    expect(model.error).toBeNull();
    expect(staged.map(({ name }) => name)).toEqual(withOther ? ['kept.pdf'] : []);
    expect(requests).toEqual([]);
    expect(controller().state.messages.find(({ role }) => role === 'operator')).toBeUndefined();
    expect(model.unsentFile).toMatchObject({ id: gone.id, words: 'File not found', retry: false });
    expect(toast.mock.calls).toEqual([[NOT_SENT]]);
    expect(model.conversation.files).toEqual([]);
  });
  it('stops the send and names the file on its tile when it exists but cannot be read', async () => {
    const { client, staged, requests } = recordingClient(async name => stagedResult(name, 8));
    await mountServed(client);
    const value = sendValue('Check these', [await attach(upload('kept.pdf', '%PDF-1.4')), await attach(failing('locked.pdf', 'NotReadableError'))]);
    for (let press = 1; press <= 2; press++) {
      toast.mockClear();
      await act(async () => { expect(await model.send(value)).toBe('stopped'); });
      expect(model.unsentFile).toEqual({ id: value.files[1].id, words: 'Could not read the file', retry: false });
      expect(toast.mock.calls).toEqual([[NOT_SENT]]);
    }
    expect(staged.map(({ name }) => name)).toEqual(['kept.pdf']);
    expect(requests).toEqual([]);
  });
  it('sends no mark when every file is present', async () => {
    const { client, requests } = recordingClient(async name => stagedResult(name, 8));
    await mountServed(client);
    const kept = await attach(upload('kept.pdf', '%PDF-1.4'));
    await act(async () => { await model.send(sendValue('Check this', [kept])); });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).not.toHaveProperty('attachmentsLeftOut');
  });
  it('still saves a spreadsheet whose file is gone at Send, from the content read when it was attached', async () => {
    const registered: AssistantFile[] = [];
    const { client, requests } = recordingClient(async name => stagedResult(name, 1));
    await mountServed(client, { async onAttachFile() { return file; }, async onRegisterSpreadsheet(saved) { registered.push(saved); } });
    const sheet = await attach(failing('People.csv', 'NotFoundError'));
    await act(async () => { expect(await model.send(sendValue('Check this', [sheet]))).toBe('waiting'); });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(registered.map(({ workbook }) => workbook)).toEqual([file.workbook]);
    expect(requests[0]).not.toHaveProperty('attachmentsLeftOut');
  });
  it('ignores a second Send while the first one uploads', async () => {
    const gate = Promise.withResolvers<void>();
    const { client, staged, requests } = recordingClient(async name => {
      await gate.promise;
      return stagedResult(name, 8);
    });
    await mountServed(client);
    const value = sendValue('Check this file', [await attach(upload('report.pdf', '%PDF-1.4'))]);
    let first!: ReturnType<typeof model.send>;
    await act(async () => { first = model.send(value); });
    expect(model.busy).toBe(true);
    await act(async () => { expect(await model.send(value)).toBe('stopped'); });
    gate.resolve();
    await act(async () => { expect(await first).toBe('waiting'); });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(staged).toHaveLength(1);
  });
  it('refuses eleven PDFs at send and sends the first ten in order after removal', async () => {
    const { client, staged, requests } = recordingClient(async name => stagedResult(name, 8));
    const controller = await mountServed(client);
    const files: AssistantFile[] = [];
    for (let index = 1; index <= 11; index++) files.push(await attach(upload(`scan-${String(index)}.pdf`, '%PDF-1.4')));
    const message = 'File these as Emergency Contact. Skip OnBase.';
    await act(async () => controller().onAction({ type: 'edit', value: message }));
    await act(async () => { expect(await model.send(sendValue(message, files))).toBe('stopped'); });
    expect(toast).toHaveBeenLastCalledWith(NOT_SENT);
    expect(model.error).toBe('Attach at most 10 files to one message.');
    expect(requests).toHaveLength(0);
    expect(staged).toHaveLength(0);
    const selected = files.slice(0, 10);
    await act(async () => { await model.send(sendValue(message, selected)); });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(staged.map(({ name }) => name)).toEqual(selected.map(({ name }) => name));
    expect(requests[0]?.attachments).toHaveLength(10);
  });
  it('refuses an unsupported type before any upload or send, with a plain reason', async () => {
    const { client, staged, requests } = recordingClient(async name => stagedResult(name, 1));
    await mountServed(client);
    await act(async () => { await expect(model.attachFile(upload('bad.exe'))).rejects.toThrow(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNSUPPORTED); });
    expect(staged).toHaveLength(0); expect(requests).toHaveLength(0);
  });
  it('refuses an oversized file before any upload', async () => {
    const { client, staged } = recordingClient(async name => stagedResult(name, 1));
    await mountServed(client);
    await act(async () => { await expect(model.attachFile(upload('notes.txt', 'x', 33 * 1024))).rejects.toThrow(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_TOO_LARGE); });
    expect(staged).toHaveLength(0);
  });
  it.each<[string, () => Promise<AssistantStageResult>, FileProblem]>([
    ['a lost upload', async () => { throw new Error('500'); }, { words: 'Could not upload the file', retry: true }],
    ['a server refusal', async () => ({ state: 'refused', code: 'ASSISTANT_ATTACHMENT_INVALID' }), { words: 'Damaged file', retry: false }],
  ])('names the file for %s at Send and uploads again on the next Send', async (_case, refuse, problem) => {
    let failing = true;
    const { client, staged, requests } = recordingClient(async name => failing ? refuse() : stagedResult(name, 8));
    await mountServed(client);
    const value = sendValue('Check this file', [await attach(upload('report.pdf', '%PDF-1.4'))]);
    await act(async () => { expect(await model.send(value)).toBe('stopped'); });
    expect(model.unsentFile).toEqual({ id: value.files[0].id, ...problem });
    expect(requests).toEqual([]);
    failing = false;
    await act(async () => { expect(await model.send(value)).toBe('waiting'); });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(model.unsentFile).toBeUndefined();
    expect(staged).toHaveLength(2);
  });
  it('keeps a csv on the spreadsheet path: not staged, labelled as such, not named in the request', async () => {
    const { client, staged, requests } = recordingClient(async name => stagedResult(name, 1));
    const controller = await mountServed(client, { async onAttachFile(picked) { return { ...file, name: picked!.name }; }, async onRegisterSpreadsheet() {} });
    let attached: AssistantFile | null = null;
    await act(async () => { attached = await model.attachFile(upload('tracker.csv', 'Name,Hire date')); });
    expect(staged).toHaveLength(0); expect(attached).toMatchObject({ stage: { state: 'spreadsheet' } });
    await act(async () => controller().onAction({ type: 'edit', value: 'Check this file' }));
    await act(async () => { await model.send(sendValue('Check this file', [attached!])); });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].attachments).toBeUndefined();
  });
});
async function closeDelivery(server: ReturnType<typeof assistantHistoryServer>) {
  await act(async () => root?.unmount());
  root = undefined;
  server.close();
}
async function workbookSession() {
  const { client } = await world.open();
  await client.readProfileSession();
  return createHubAssistantSession('chat', createSpreadsheetWiringAdapter(client));
}
async function mountUnknownDelivery(screen = false) {
  let session: ReturnType<typeof workbookSession> | undefined;
  const ports: AssistantPorts = { async onRegisterSpreadsheet(saved) {
    session ??= workbookSession();
    await (await session).register(saved);
  } };
  const server = assistantHistoryServer();
  const sent: AssistantTurnOperation[] = [], uploaded: string[] = [];
  const reads: { failing: boolean; held?: Promise<void> } = { failing: false }, sends = { lost: false };
  const client = resultClient({
    ...server.client,
    async assistantStageAttachment(conversationId: string, { name, bytes }: Readonly<{ name: string; bytes: Uint8Array }>): Promise<AssistantStageResult> {
      const { id, mediaType, byteLength, expiresAt } = server.repository.stage({ id: crypto.randomUUID(), conversationId, mediaType: 'application/pdf', name, bytes, now: server.now() });
      uploaded.push(id);
      return { state: 'staged', attachment: { id, mediaType, name, byteLength, expiresAt } };
    },
    async assistantConversation(id: string) {
      if (reads.failing) throw new TypeError('readback unavailable');
      await reads.held;
      return { ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) };
    },
    async assistantChangeTurn(operation: AssistantTurnOperation) {
      sent.push(operation);
      assert.ok(operation.operation === 'enqueue');
      if (sends.lost) throw new TypeError('lost request');
      server.repository.changeQueue(operation, server.now(), { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT });
      if (reads.failing) throw new TypeError('lost mutation response');
      return { state: 'updated' as const };
    },
    async assistantRespond(): Promise<ScriptedReply> { throw new Error('unexpected direct send'); },
  });
  const history = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, server.profileId, new AbortController().signal);
  const id = history.chats.selectedId?.();
  if (id === undefined) throw new Error('missing chat');
  function Harness() {
    const served = useAssistantController(client, server.profileId, { history, chatId: id, readModels: false, shellMounted: false });
    model = useAssistantPanel({ conversationPort, ports, served });
    composer = useComposer({ initialText: 'yes', onSend: model.send });
    if (screen) return createElement(TooltipProvider, null, createElement(ComposerInput, { draft: { initialText: 'yes' }, onSend: model.send, onAttachFile: model.attachFile }));
    return null;
  }
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(Harness)));
  return { server, sent, uploaded, reads, sends, id };
}
it.each(['text', 'same spreadsheet', 'different spreadsheet'])('reconciles the composer draft after unknown delivery with %s', async scenario => {
  const { server, sent, reads, id } = await mountUnknownDelivery();
  try {
    if (scenario !== 'text') await act(async () => composer.setFiles([{ ...file, stage: { state: 'spreadsheet' } }]));
    reads.failing = true;
    await act(async () => { await composer.send(); });
    expect(model.error).toBe(ASSISTANT_UNKNOWN_NOTICE);
    expect(composer.text).toBe('yes');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ operation: 'enqueue', request: { message: 'yes' } });
    assert.ok(sent[0]?.operation === 'enqueue');
    expect(sent[0].request.attachments).toBeUndefined();
    reads.failing = false;
    if (scenario === 'different spreadsheet') {
      await act(async () => composer.setFiles([{ ...file, id: 'other-book', stage: { state: 'spreadsheet' } }]));
      await act(async () => { await composer.send(); });
      expect(model.error).toBeNull();
      expect(composer.text).toBe('');
      expect(composer.files).toEqual([]);
      expect(sent).toHaveLength(2);
      assert.ok(sent[1]?.operation === 'enqueue');
      expect(sent[1].request.attachments).toBeUndefined();
      expect(server.repository.queueView(id, server.now())?.items).toHaveLength(2);
      return;
    }
    await act(async () => { await composer.send(); });
    expect(model.error).toBeNull();
    expect(composer.text).toBe('');
    expect(composer.files).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(server.repository.queueView(id, server.now())?.items).toHaveLength(1);
    await act(async () => { await composer.send(); });
    expect(sent).toHaveLength(1);
    expect(server.repository.queueView(id, server.now())?.items).toHaveLength(1);
  } finally {
    await closeDelivery(server);
  }
});
it('never uploads or sends a received message with its file a second time after unknown delivery', async () => {
  const { server, sent, uploaded, reads, id } = await mountUnknownDelivery();
  try {
    const source = new File(['%PDF-1.4'], 'report.pdf');
    await act(async () => composer.setFiles([{ id: 'report', name: 'report.pdf', status: 'Attached', stage: { state: 'ready', source } }]));
    reads.failing = true;
    await act(async () => { await composer.send(); });
    expect(model.error).toBe(ASSISTANT_UNKNOWN_NOTICE);
    expect(uploaded).toHaveLength(1);
    reads.failing = false;
    await act(async () => { await composer.send(); });
    expect(model.error).toBeNull();
    expect(composer.text).toBe('');
    expect(composer.files).toEqual([]);
    expect(uploaded).toHaveLength(1);
    expect(sent.map(operation => operation.operation === 'enqueue' ? operation.request.attachments : undefined)).toEqual([uploaded]);
    expect(server.repository.queueView(id, server.now())?.items).toHaveLength(1);
    await act(async () => { await composer.send(); });
    expect(uploaded).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(server.repository.queueView(id, server.now())?.items).toHaveLength(1);
  } finally {
    await closeDelivery(server);
  }
});
it('keeps a text the operator changed while Relay confirms the earlier message, and sends it as its own', async () => {
  const { server, sent, reads, id } = await mountUnknownDelivery();
  try {
    reads.failing = true;
    await act(async () => { await composer.send(); });
    expect(model.error).toBe(ASSISTANT_UNKNOWN_NOTICE);
    reads.failing = false;
    const gate = Promise.withResolvers<void>();
    reads.held = gate.promise;
    let confirming!: Promise<void>;
    await act(async () => { confirming = composer.send(); });
    await act(async () => composer.setText('yes, both rows'));
    await act(async () => {
      gate.resolve();
      await confirming;
    });
    expect(model.error).toBeNull();
    expect(composer.text).toBe('yes, both rows');
    expect(sent).toHaveLength(1);
    expect(server.repository.queueView(id, server.now())?.items).toHaveLength(1);
    await act(async () => { await composer.send(); });
    expect(composer.text).toBe('');
    expect(sent.map(operation => operation.operation === 'enqueue' ? operation.request.message : undefined)).toEqual(['yes', 'yes, both rows']);
    expect(server.repository.queueView(id, server.now())?.items).toHaveLength(2);
  } finally {
    await closeDelivery(server);
  }
});
it('never sends a message twice when its reply was lost after a refused file was left out', async () => {
  const { server, sent, uploaded, reads, id } = await mountUnknownDelivery();
  try {
    const dropFailed = vi.fn(() => []);
    reads.failing = true;
    await act(async () => { await composer.send(dropFailed); });
    expect(model.error).toBe(ASSISTANT_UNKNOWN_NOTICE);
    expect(dropFailed).not.toHaveBeenCalled();
    reads.failing = false;
    await act(async () => { await composer.send(dropFailed); });
    expect(model.error).toBeNull();
    expect(composer.text).toBe('');
    expect(composer.files).toEqual([]);
    expect(uploaded).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ request: { attachmentsLeftOut: true } });
    expect(server.repository.queueView(id, server.now())?.items).toHaveLength(1);
    await act(async () => { await composer.send(dropFailed); });
    expect(uploaded).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(server.repository.queueView(id, server.now())?.items).toHaveLength(1);
  } finally {
    await closeDelivery(server);
  }
});
it('marks a queued message whose refused file never became an attachment', async () => {
  const { server, sent } = await mountUnknownDelivery();
  const dropFailed = vi.fn(() => []);
  try {
    await act(async () => { await composer.send(dropFailed); });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ request: { message: 'yes', attachmentsLeftOut: true } });
    expect(dropFailed).toHaveBeenCalledTimes(1);
  } finally {
    await closeDelivery(server);
  }
});
function attachedPdf(name: string) {
  const source = new File(['%PDF-1.4'], name);
  const attached: AssistantFile = { id: name, name, status: 'Attached', stage: { state: 'ready', source } };
  return { source, attached };
}
function goneFile(source: File) {
  return vi.spyOn(source, 'arrayBuffer').mockRejectedValue(new DOMException('The file could not be found.', 'NotFoundError'));
}

it.each([
  { name: 'the same text with the file back', text: 'yes', back: true },
  { name: 'an edited text with the file back', text: 'File these', back: true },
  { name: 'the same text with the file still gone', text: 'yes', back: false },
])('rechecks a missing file before sending: $name', async ({ text, back }) => {
  const { server, sent, uploaded, id } = await mountUnknownDelivery();
  try {
    const kept = attachedPdf('kept.pdf');
    const gone = attachedPdf('gone.pdf');
    const read = goneFile(gone.source);
    await act(async () => composer.setFiles([kept.attached, gone.attached]));
    await act(async () => { await composer.send(); });
    expect(model.error).toBeNull();
    expect(model.unsentFile?.id).toBe(gone.attached.id);
    expect(uploaded).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(server.repository.queueView(id, server.now())?.items).toEqual([]);
    if (back) read.mockRestore();
    await act(async () => composer.setText(text));
    await act(async () => { await composer.send(); });
    expect(model.error).toBeNull();
    if (!back) {
      expect(composer.text).toBe(text);
      expect(composer.files).toEqual([kept.attached, gone.attached]);
      expect(uploaded).toHaveLength(1);
      expect(sent).toEqual([]);
      expect(server.repository.queueView(id, server.now())?.items).toEqual([]);
      return;
    }
    expect(composer.files).toEqual([]);
    expect(uploaded).toHaveLength(2);
    expect(sent).toHaveLength(1);
    assert.ok(sent[0]?.operation === 'enqueue');
    expect(sent[0].request).toMatchObject({ message: text, attachments: uploaded });
    expect(sent[0].request.attachmentsLeftOut).toBeUndefined();
    expect(model.conversation.files.map(({ name }) => name)).toEqual(['kept.pdf', 'gone.pdf']);
    expect(server.repository.queueView(id, server.now())?.items).toHaveLength(1);
  } finally {
    await closeDelivery(server);
  }
});
it('retries an absent message with its uploaded file and edited text after readback', async () => {
  const { server, sent, uploaded, sends, id } = await mountUnknownDelivery();
  try {
    const kept = attachedPdf('kept.pdf');
    await act(async () => composer.setFiles([kept.attached]));
    sends.lost = true;
    await act(async () => { await composer.send(); });
    expect(model.error).toBe(ASSISTANT_UNKNOWN_NOTICE);
    expect(composer.files).toEqual([kept.attached]);
    expect(server.repository.queueView(id, server.now())?.items).toEqual([]);
    sends.lost = false;
    await act(async () => composer.setText('File these'));
    await act(async () => { await composer.send(); });
    expect(model.error).toBeNull();
    expect(uploaded).toHaveLength(1);
    expect(sent).toHaveLength(2);
    assert.ok(sent[1]?.operation === 'enqueue');
    expect(sent[1]).toMatchObject({ request: { message: 'File these', attachments: uploaded } });
    expect(sent[1].request.attachmentsLeftOut).toBeUndefined();
    expect(model.conversation.files.map(({ name }) => name)).toEqual(['kept.pdf']);
    expect(server.repository.queueView(id, server.now())?.items).toHaveLength(1);
  } finally {
    await closeDelivery(server);
  }
});
function deliveryFiles(scenario: string) {
  const pdf = scenario === 'replacement PDF', edited = scenario === 'edited prompt with same spreadsheet';
  const book = { ...file, stage: { state: 'spreadsheet' as const } }, other = { ...book, id: 'other-book' };
  const first = pdf ? [attachedPdf('gone.pdf').attached] : edited ? [other, book] : [book];
  const next = pdf ? attachedPdf('new.pdf').attached : edited ? book : other;
  const text = pdf ? 'File this' : edited ? 'Check totals' : 'yes';
  return { pdf, first, next, text, ids: edited ? [other.id, book.id] : [first[0].id, next.id] };
}
it.each(['replacement PDF', 'different spreadsheet', 'edited prompt with same spreadsheet'])('retains accepted files once after unknown delivery with %s', async scenario => {
  const { server, sent, uploaded, reads, id } = await mountUnknownDelivery();
  try {
    const { pdf, first, next, text, ids } = deliveryFiles(scenario);
    await act(async () => composer.setFiles(first));
    reads.failing = true;
    await act(async () => { await composer.send(); });
    expect([model.error, model.conversation.files]).toEqual([ASSISTANT_UNKNOWN_NOTICE, []]);
    expect(composer.text).toBe('yes');
    expect(sent).toHaveLength(1);
    reads.failing = false;
    await act(async () => composer.setFiles([next]));
    await act(async () => composer.setText(text));
    await act(async () => { await composer.send(); });
    expect([model.error, composer.text, composer.files]).toEqual([null, '', []]);
    expect(model.conversation.files.map(entry => entry.id)).toEqual(ids);
    if (pdf) expect(model.conversation.files.map(entry => entry.name)).toEqual(['gone.pdf', 'new.pdf']);
    expect(uploaded).toHaveLength(pdf ? 2 : 0);
    expect(sent).toHaveLength(2);
    assert.ok(sent[0]?.operation === 'enqueue' && sent[1]?.operation === 'enqueue');
    expect(sent[0].request.attachments).toEqual(pdf ? [uploaded[0]] : undefined);
    expect(sent[1].request.attachments).toEqual(pdf ? [uploaded[1]] : undefined);
    expect(sent[1].request.message).toBe(text);
    expect(sent[1].request).not.toHaveProperty('attachmentsLeftOut');
    const items = server.repository.queueView(id, server.now())?.items;
    expect(items?.map(item => [item.messageId, item.message])).toEqual([[sent[0].request.messageId, 'yes'], [sent[1].request.messageId, text]]);
  } finally { await closeDelivery(server); }
});
it('keeps a missing file with or without text until the operator removes it', async () => {
  const { server, sent } = await mountUnknownDelivery();
  try {
    const source = new File(['%PDF-1.4'], 'gone.pdf');
    vi.spyOn(source, 'arrayBuffer').mockRejectedValue(new DOMException('The file could not be found.', 'NotFoundError'));
    await act(async () => {
      composer.setText('');
      composer.setFiles([{ id: 'gone', name: 'gone.pdf', status: 'Attached', stage: { state: 'ready', source } }]);
    });
    await act(async () => { await composer.send(); });
    expect(sent).toEqual([]);
    expect(composer.files).toHaveLength(1);
    expect(model.error).toBeNull();
    await act(async () => composer.setText('Check this'));
    await act(async () => { await composer.send(); });
    expect(sent).toEqual([]);
    expect(composer.files).toHaveLength(1);
    expect(composer.text).toBe('Check this');
    await act(async () => composer.setFiles([]));
    await act(async () => { await composer.send(); });
    assert.ok(sent[0]?.operation === 'enqueue');
    expect(sent[0].request).not.toHaveProperty('attachmentsLeftOut');
    expect(sent).toHaveLength(1);
    expect(composer.files).toEqual([]);
    expect(composer.text).toBe('');
  } finally {
    await closeDelivery(server);
  }
});
it('keeps a later refusal when Send confirms an earlier delivery', async () => {
  const { server, sent, reads } = await mountUnknownDelivery(true);
  try {
    const send = () => act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
    reads.failing = true;
    await send();
    expect(model.error).toBe(ASSISTANT_UNKNOWN_NOTICE);
    const input = host.querySelector<HTMLInputElement>('input[type="file"]');
    assert.ok(input);
    Object.defineProperty(input, 'files', { value: [new File(['sample'], 'later.zip')] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    const later = host.querySelector('[aria-label="Remove attachment later.zip"]');
    assert.ok(later);
    reads.failing = false;
    await send();
    expect(sent).toHaveLength(1);
    expect(model.error).toBeNull();
    expect(host.querySelector('textarea')?.value).toBe('');
    expect(host.querySelectorAll('.hub-file')).toHaveLength(1);
    expect(host.querySelector('[aria-label="Remove attachment later.zip"]')).toBe(later);
    expect(host.textContent).toContain('Type not supported');
    expect(host.querySelector('[aria-label="Retry later.zip"]')).toBeNull();
  } finally {
    await closeDelivery(server);
  }
});
