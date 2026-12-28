import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { vi } from 'vitest';
import { createRowStore, type AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { ChatGptAccountContext, type ChatGptAccountResource } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import { spreadsheetChatRegistrationPort } from '../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-chat-registration-model.js';
import type { AssistantM1Request } from '../../../../src/models/dashboard/assistant.js';
import type { AssistantAccessView } from '../../../../src/models/dashboard/chatgpt-account.js';
import { assistantAccountPort } from '../../fixtures/dashboard/assistant-story-fixtures.js';
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from '../../fixtures/dashboard/fixture-chatgpt-account.js';
import { MeasurementFreeResizeObserver } from '../settings-storage-doctor-fixtures.js';
import { countSubscriptions, historyGates, openChat, scenario, traceConversationReads, type RetentionMode } from './assistant-retention-scenario.js';
import type { createRunJourneyWorld } from './run-journey-world.js';
import { commandBindingFixture } from './run-wiring-logs-harness.js';

type Chat = Awaited<ReturnType<typeof openChat>>;
type Session = ReturnType<typeof createHubAssistantSession>;
type Setup = Awaited<ReturnType<typeof prepareRetention>>;
export type RetentionPanel = Awaited<ReturnType<typeof openRetentionPanel>>;

interface Wire {
  unavailable: boolean;
  pushed: boolean;
  refusal: string | undefined;
  directSignal: AbortSignal | undefined;
  delivery: ReturnType<Chat['client']['assistantRespond']> | undefined;
}

async function openSessions({ client, history, chatId }: Chat, switching: boolean) {
  const create = vi.fn(client.workbookCreate.bind(client)), save = vi.fn(client.workbookSave.bind(client));
  const adapter = createSpreadsheetWiringAdapter({ ...client, workbookCreate: create, workbookSave: save });
  const registration = vi.spyOn(spreadsheetChatRegistrationPort(adapter), 'register');
  const session = createHubAssistantSession(chatId, adapter, { retainedDraft: history.draft(chatId) });
  const other = switching ? createHubAssistantSession((await history.chats.create()).id, adapter) : undefined;
  if (other) await history.chats.select?.(chatId);
  return { create, save, registration, session, other };
}

function openAccount(initialKey: AssistantAccessView | undefined) {
  assert.ok(FIXTURE_CHATGPT_OCR_AVAILABLE.account.state === 'connected');
  const connected = FIXTURE_CHATGPT_OCR_AVAILABLE.account;
  const access: { resource: ChatGptAccountResource; key: AssistantAccessView | undefined } = {
    resource: { state: 'loaded', account: connected }, key: initialKey,
  };
  const account = { ...assistantAccountPort(connected), getResource: () => access.resource, getAssistantAccess: () => access.key };
  const port: ReturnType<typeof assistantAccountPort> = account;
  const snapshot = vi.spyOn(account, 'getSnapshot'), { binding } = commandBindingFixture(), rows = createRowStore();
  const commands = { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, rows } } };
  return { connected, access, account, snapshot, binding, rows, owner: { port, commands } };
}

function recordTraffic(mode: RetentionMode, chat: Chat, session: Session) {
  const { client, history } = chat;
  assert.ok(typeof client.assistantStageAttachment === 'function');
  const staged = vi.fn(client.assistantStageAttachment.bind(client)), registered = vi.spyOn(session, 'register');
  const operations: string[] = [], stored: string[] = [], gate = Promise.withResolvers<void>(), attempts: AssistantM1Request[] = [], order: string[] = [];
  const observed = vi.spyOn(history, 'observe'), sends = vi.spyOn(session.draft, 'runSend');
  const retained = vi.spyOn(session.conversationPort, 'retain'), navigation = vi.fn(), toast = vi.fn();
  const subscriptions = countSubscriptions(session);
  const wire: Wire = { unavailable: mode.startsWith('late'), pushed: false, refusal: undefined, directSignal: undefined, delivery: undefined };
  const gates = historyGates(mode, chat, stored, () => wire.pushed);
  const storeRequest = Promise.withResolvers<void>();
  return { staged, registered, operations, stored, gate, attempts, order, observed, sends, retained, navigation, toast, subscriptions, wire, ...gates, storeRequest };
}

async function prepareRetention(world: ReturnType<typeof createRunJourneyWorld>, mode: RetentionMode) {
  const chat = await openChat(world), flags = scenario(mode);
  const sessions = await openSessions(chat, flags.switching);
  return { mode, ...chat, ...flags, ...sessions, ...openAccount(flags.initialKey), ...recordTraffic(mode, chat, sessions.session) };
}

function attempt({ order, attempts }: Setup, request: AssistantM1Request) {
  order.push('request');
  attempts.push(request);
}

async function respond(setup: Setup, request: AssistantM1Request, signal: AbortSignal | undefined) {
  const { mode, client, history, chatId, early, retry, rejected, wire, gate, storeRequest, attempts, stored } = setup;
  wire.directSignal = signal;
  attempt(setup, request);
  if (early) {
    wire.delivery = storeRequest.promise.then(() => client.assistantRespond(request));
    await gate.promise;
    throw new Error('Cancelled before storage');
  }
  if (retry && attempts.length === 1) throw new Error('Connection lost before delivery');
  if (rejected) await history.local(chatId, 'Concurrent local entry');
  const result = await client.assistantRespond(request, signal);
  if (result.kind === 'result' && result.result.state === 'no-reply' && result.result.turn === null) wire.refusal = result.result.reason;
  if (result.receipt) stored.push(result.receipt.messageId);
  if (!retry) await gate.promise;
  if (mode === 'direct uncertain') throw new Error('Delivery unknown');
  if (mode.includes('lost response') || mode === 'direct lost answer text') throw new Error('Response lost after acceptance');
  return result;
}

function gatedQueries(setup: Setup) {
  const { mode, client, change, direct, crossed, wire, gate, staged, stored, operations, order, readQuery } = setup;
  const queries: AssistantQueries = {
    ...client,
    async assistantStageAttachment(...args) {
      const result = await staged(...args);
      order.push('staged');
      if (mode === 'disabled during staging') await gate.promise;
      return result;
    },
    assistantRespond: (request, signal) => respond(setup, request, signal),
    assistantConversation: (id, signal) => readQuery(id, signal, wire.unavailable, crossed),
    async assistantChangeTurn(operation, signal) {
      operations.push(operation.operation);
      if (operation.operation === 'enqueue') attempt(setup, operation.request);
      const result = await change(operation, signal);
      if (operation.operation === 'enqueue' && result.state === 'updated') stored.push(operation.request.messageId);
      await gate.promise;
      if (wire.unavailable || mode === 'crossed usage' || mode === 'pushed usage') throw new Error('Acknowledgement lost');
      return result;
    },
  };
  if (direct) delete queries.assistantChangeTurn;
  return queries;
}

function mountPanel(setup: Setup, queries: AssistantQueries) {
  const { mode, profileId, history, session, early, crossed, pushedFinal, owner, navigation, toast, order, attempts, registration, create } = setup;
  let turn: string | undefined;
  let controller!: ReturnType<typeof useAssistantController>;
  function Harness({ current, version, open }: { current: Session; version: number; open: boolean }) {
    const id = current.conversationPort.initial().id;
    const withCommands = early || mode.startsWith('direct pushed') || mode === 'actor replacement' || crossed || pushedFinal || mode === 'pushed usage';
    const served = useAssistantController(queries, profileId, { history, chatId: id, readModels: open, onNavigation: navigation, toast,
      commands: withCommands ? owner.commands : undefined });
    controller = served;
    turn = served.state.turn.state;
    return createElement(AssistantPanel, { key: id + version, served, draft: current.draft,
      conversationPort: current.conversationPort, onRegisterSpreadsheet: async file => {
        assert.deepEqual([order, attempts.length, registration.mock.calls.length], [['staged'], 0, 0]);
        await current.register(file);
        assert.deepEqual([attempts.length, registration.mock.calls.length, create.mock.calls.length], [0, 1, 1]);
        order.push('registered');
      }, onAttachFile: file => file ? current.attach(file) : Promise.resolve(null) });
  }
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const show = (current = session, version = 1, open = false) => act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: owner.port },
    createElement(TooltipProvider, null, createElement(Harness, { current, version, open })))));
  const view = {
    get controller() { return controller; },
    get turn() { return turn; },
  };
  return { host, root, show, view };
}

export async function openRetentionPanel(world: ReturnType<typeof createRunJourneyWorld>, mode: RetentionMode) {
  const setup = await prepareRetention(world, mode), queries = gatedQueries(setup);
  const checkReads = traceConversationReads(setup, queries);
  return { ...setup, checkReads, ...mountPanel(setup, queries) };
}
