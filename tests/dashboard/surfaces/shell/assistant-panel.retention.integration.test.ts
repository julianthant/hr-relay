// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import type { AssistantTurnOperation } from '../../../../src/models/dashboard/assistant.js';
import { createRunJourneyWorld } from '../../../support/helpers/dashboard/run-journey-world.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

it('retains the stored attachment once when the panel remounts before queue acknowledgement', async () => {
  const relay = await world.open('assistant-models');
  const { client } = relay;
  await client.readProfileSession();
  assert.ok(client.assistantModelPreference && client.assistantHistory && client.assistantConversation && client.assistantHistoryWrite && client.assistantChangeTurn);
  const { profileId } = await client.assistantModelPreference();
  const lifetime = new AbortController();
  const history = await createAssistantHistory({
    assistantHistory: client.assistantHistory.bind(client),
    assistantConversation: client.assistantConversation.bind(client),
    assistantHistoryWrite: client.assistantHistoryWrite.bind(client),
  }, sessionStorage, profileId, lifetime.signal);
  const chatId = history.chats.selectedId?.();
  assert.ok(chatId);
  const session = createHubAssistantSession(chatId, createSpreadsheetWiringAdapter(client));
  const gate = Promise.withResolvers<void>();
  const change = client.assistantChangeTurn.bind(client);
  const stored: string[] = [];
  const queries = { ...client, async assistantChangeTurn(operation: AssistantTurnOperation, signal?: AbortSignal) {
    const result = await change(operation, signal);
    if (operation.operation === 'enqueue' && result.state === 'updated') stored.push(operation.request.messageId);
    await gate.promise;
    return result;
  } };
  function Harness({ version }: { version: number }) {
    const served = useAssistantController(queries, profileId, { history, chatId, readModels: false });
    return createElement(AssistantPanel, { key: version, served: { ...served, canCompose: true }, draft: session.draft,
      conversationPort: session.conversationPort, onAttachFile: file => file ? session.attach(file) : Promise.resolve(null) });
  }
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const show = (version: number) => act(async () => root.render(createElement(TooltipProvider, null, createElement(Harness, { version }))));
  try {
    await show(1);
    const input = host.querySelector<HTMLInputElement>('input[type="file"]');
    const box = host.querySelector('textarea');
    assert.ok(input && box);
    Object.defineProperty(input, 'files', { value: [new File(['Synthetic note'], 'note.txt')] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, 'Read this note');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await relay.press(() => host, /^Send message$/u);
    const id = await relay.waitFor(() => stored[0], 'a confirmed queue write');
    await show(2);
    assert.equal(session.conversationPort.initial().files.length, 0);
    assert.equal(host.querySelector('textarea')?.value, 'Read this note');
    await act(async () => gate.resolve());
    await relay.waitFor(() => session.conversationPort.initial().files[0], 'the retained file');
    assert.deepEqual(session.conversationPort.initial().files.map(file => file.name), ['note.txt']);
    assert.equal(host.querySelector('textarea')?.value, '');
    const view = await client.assistantConversation(chatId);
    assert.ok(view.messages.some(row => row.id === id) || view.turnQueue?.items.some(row => row.messageId === id));
    assert.equal(stored.length, 1);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writeAttempts(), []);
  } finally {
    gate.resolve();
    await act(async () => root.unmount());
    lifetime.abort();
    host.remove();
  }
});
