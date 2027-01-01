import { createStartCommandResultQuery } from '../../../runs/queries/start-command-result.js';
import { AssistantAuthorizationError, createAssistantSessionAuthorization } from '../../../assistant/authorization.js';
import { createAssistantChangeFeed, reportChainChanges, reportHistoryChanges } from '../../../assistant/change-feed.js';
import type { AssistantPlugin } from '../../../assistant/plugins/plugin.js';
import { sessionsPlugin } from '../../../assistant/plugins/sessions/index.js';
import { createAssistantM1Service, type AssistantM1ServiceOptions } from '../../../assistant/service.js';
import { createAssistantTypedProposals, latestAssistantPdfBatch, type AssistantTypedProposalPorts } from '../../../assistant/typed-proposals.js';
import { assistantChainPlugin, createAssistantChains } from '../../../assistant/chains.js';
import { createAssistantRunWatcher } from '../../../assistant/run-watcher.js';
import type { AssistantReferenceTable } from '../../../assistant/references.js';
import { type ServerReplyBinding } from '../../../assistant/replies.js';
import { selectActiveRunSettings } from '../../../runs/settings/run-settings.js';
import type { CommandRequest, CommandResult } from '../../../../rules/commands/commands.js';
import { readSettings } from '../../../runtime/settings/settings-runtime.js';
import type { AuthorityDatabase } from '../../../storage/sqlite/authority-database.js';
import { createAssistantEditApply, type LocalEditCommand } from '../../../assistant/applied-edits.js';
import { canonicalJsonStringify } from '../../../../rules/validation/canonical-json.js';
import type { WorkbookLibraryService } from '../../../workbooks/workbook-library-service.js';
import { ucpathCheckWorkflow } from '../../../../workflows/ucpath-check/workflow.js';
import { AssistantToolRefusal } from '../../../assistant/plugins/plugin.js';
import { compareSaveDecision, readSaveDecisionBinding } from '../../../assistant/save-decision-evidence.js';

import { crossCheckFor, type AssistantCrossCheck } from "./assistant-checks.js";
import { liveAssistantRun, assistantRunLabel } from "./assistant-reads.js";
export { createAssistantPluginDeps } from "./assistant-reads.js";

export function assistantSurfaceCoverage(routes: readonly Readonly<{ method: string; path: string }>[]) {
  const actions = new Map<string, Readonly<{ method: string; path: string; availability: "handoff"; reason: "operator-interface-required" }>>();
  for (const route of routes) {
    if (route.method === "ALL") continue;
    const key = `${route.method} ${route.path}`;
    actions.set(key, { method: route.method, path: route.path, availability: "handoff", reason: "operator-interface-required" });
  }
  return [...actions.values()].sort((a, b) => {
    const left = `${a.method} ${a.path}`, right = `${b.method} ${b.path}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

export function startAssistantHistoryCleanup(reclaim: () => void, report: (error: unknown) => void, intervalMs = 60 * 60 * 1000): NodeJS.Timeout {
  const timer = setInterval(() => { try { reclaim(); } catch (error) { report(error); } }, intervalMs);
  timer.unref();
  return timer;
}

export const assistantValueBindings = (table: AssistantReferenceTable): readonly ServerReplyBinding[] =>
  table.issued().map(([reference, entry]) => ({ kind: 'value-only' as const, reference, entry, value: entry.display }));

export function attributionOwnsCommand(store: AuthorityDatabase['authority']['assistantProposals'], command: CommandRequest,
  attribution: Parameters<AssistantTypedProposalPorts['submit']>[1], profileId: string): boolean {
  if (attribution.kind !== 'assistant' || command.source !== 'assistant' || attribution.requestedBy !== command.requestedBy || attribution.profileId !== profileId) return false;
  return ownsBinding(store, command, attribution);
}

function ownsBinding(store: AuthorityDatabase['authority']['assistantProposals'], command: CommandRequest,
  attribution: Extract<Parameters<AssistantTypedProposalPorts['submit']>[1], { kind: 'assistant' }>): boolean {
  const { binding } = attribution;
  if (binding.kind === 'proposal') {
    const record = store.read(binding.proposalId), row = record?.rows.find(entry => entry.rowId === binding.rowId);
    return record?.snapshot.conversationId === attribution.conversationId && record.lifecycle.state === 'answered' && record.lifecycle.answerMessageId === attribution.acceptedMessageId
      && row?.result.state === 'claimed' && row.result.commandId === command.commandId;
  }
  const claimed = store.sessions.byCommand(command.commandId)?.claim;
  return claimed !== undefined && claimed.actionId === binding.actionId && claimed.acceptedTurn.conversationId === attribution.conversationId
    && claimed.acceptedTurn.messageId === attribution.acceptedMessageId;
}

type AssistantOptions = Readonly<{
  service: Omit<AssistantM1ServiceOptions, 'history' | 'proposals' | 'tools'>;
  chainStore?: AuthorityDatabase['authority']['assistantChains'];
  watchStore?: AuthorityDatabase['authority']['assistantRunWatches'];
  onRunChange?: Parameters<typeof createAssistantChains>[0]["onRunChange"];
  database: Pick<AuthorityDatabase, 'authority' | 'withAuthorityReadSnapshot' | 'withAuthorityTransaction'>;
  starts: Pick<AssistantTypedProposalPorts, 'descriptors' | 'served' | 'plans' | 'runs' | 'guard' | 'rerunValues' | 'attachment' | 'ocrSources' | 'submit'>;
  workbooks?: () => Pick<WorkbookLibraryService, 'compatibility' | 'catalog'>;
  crossCheck?: AssistantCrossCheck;
  readPlugins: () => readonly AssistantPlugin[];
  executeEditCommand?(command: LocalEditCommand): CommandResult;
}>;

function proposalPorts(options: AssistantOptions) {
  const { database, service } = options, store = database.authority.assistantProposals;
  const browserMode = () => database.withAuthorityReadSnapshot(() => selectActiveRunSettings(database.authority)).config.browser.headless ? 'headless' as const : 'headed' as const;
  const submit: AssistantTypedProposalPorts['submit'] = (command, attribution) => {
    if (!attributionOwnsCommand(store, command, attribution, service.owner().profileId)) throw new AssistantToolRefusal('ASSISTANT_PROPOSAL_REFUSED');
    return options.starts.submit(command, attribution);
  };
  const common = { ...options.starts, submit, current: service.owner, clock: service.clock, actorId: service.actorId, browserMode };
  return common;
}

function composeProposals(options: AssistantOptions, common: ReturnType<typeof proposalPorts>) {
  const { database, service } = options, store = database.authority.assistantProposals;
  return createAssistantTypedProposals({ ...common, store, chainAnswerTurn: store.answerTurn, chainStore: options.chainStore,
    readStart: createStartCommandResultQuery(database, options.starts.descriptors, () => undefined),
    chainHistory: database.authority.assistantHistory,
    saveDecision: (runId, checkId) => database.withAuthorityReadSnapshot(() => {
      service.owner();
      const run = liveAssistantRun(options.starts.runs, runId);
      if (run === undefined) return { state: 'ineligible' };
      const binding = readSaveDecisionBinding(database.authority, run, options.starts.descriptors.resolve(run.envelope.workflow));
      if (typeof binding === 'string') return { state: binding };
      const check = checkId === null ? undefined : liveAssistantRun(options.starts.runs, checkId);
      return check === undefined ? { state: 'no-proof' } : compareSaveDecision(binding, check, database.authority, ucpathCheckWorkflow);
    }),
    workflowChoices: () => service.facts().facts,
    plannedInputs: startPlanId => {
      const record = database.authority.startPlans.get(startPlanId);
      return record === undefined ? undefined : { capturedAt: record.plannedAt, runs: record.planned };
    },
    ...(options.workbooks === undefined ? {} : { pdfBatch: (conversationId: string) => {
      const chat = database.authority.assistantHistory.conversation(conversationId, service.clock.now().toISOString());
      return chat === undefined ? undefined : latestAssistantPdfBatch(chat.messages);
    } }),
    pdfRoster: descriptor => database.withAuthorityReadSnapshot(() => {
      const workbooks = options.workbooks?.();
      if (workbooks === undefined) return undefined;
      const workflow = workbooks.compatibility([descriptor]).workflows.find(item => item.workflowId === descriptor.id);
      if (workflow?.selectionState !== 'available' || workflow.lastUsed === null) return undefined;
      const catalog = workbooks.catalog();
      const references = [], names = [];
      for (const { libraryId, sheetId } of workflow.lastUsed.sources) {
        const source = workflow.sources.find(item => item.libraryId === libraryId && item.sheetId === sheetId);
        const workbook = catalog.find(item => item.libraryId === libraryId);
        if (source === undefined || workbook === undefined || workbook.version !== source.version) return undefined;
        references.push({ entry: 1, libraryId, sheetId, expectedVersion: workbook.version });
        names.push(`${workbook.name} · ${source.sheetName}`);
      }
      return { references, names };
    }),
  });
}

function editCommands(options: AssistantOptions) {
  const { database, service } = options;
  let activeEdit: LocalEditCommand | undefined;
  const applyEdit = createAssistantEditApply({ clock: service.clock, transaction: work => database.withAuthorityTransaction(work),
    record: input => database.authority.assistantAppliedEdits.insert(input),
    execute(command) {
      if (activeEdit !== undefined || options.executeEditCommand === undefined || command.source !== "assistant"
        || command.requestedBy !== service.actorId || !["apply-settings", "notification-read", "notification-unread"].includes(command.type)) {
        throw new AssistantAuthorizationError('assistant-effect-not-authorized');
      }
      activeEdit = command;
      try {
        const result = options.executeEditCommand(command);
        if (result.commandId !== command.commandId) throw new Error('assistant-edit-command-result-mismatch');
        return result;
      } finally { activeEdit = undefined; }
    },
  });
  return { applyEdit, currentEdit: () => activeEdit };
}

export function composeAssistant(options: AssistantOptions) {
  const { database, service } = options, store = database.authority.assistantProposals;
  const common = proposalPorts(options);
  const changes = createAssistantChangeFeed();
  const history = () => reportHistoryChanges(database.authority.assistantHistory, changes.changed);
  const proposals = composeProposals(options, common);
  const sessions = createAssistantSessionAuthorization({ ...common, claims: store.sessions,
    fullAccessRevision: () => database.withAuthorityReadSnapshot(() => {
      const { revision, settings } = readSettings(database.authority);
      return settings.preferences?.assistantFullAccess === true ? revision : undefined;
    }) });
  const crossCheckPorts = crossCheckFor(options);
  const atomic = <T>(work: () => T) => database.withAuthorityTransaction(() => work());
  const plugins = () => [...options.readPlugins(), proposals.plugin, sessionsPlugin(), ...(options.chainStore === undefined ? [] : [assistantChainPlugin()])];
  const chains = options.chainStore === undefined ? undefined : createAssistantChains({ store: reportChainChanges(options.chainStore, changes.changed), proposals, session: sessions,
    runs: options.starts.runs, readClaim: id => store.sessions.byAction(id), attachment: options.starts.attachment, plugins, atomic, clock: service.clock, onRunChange: options.onRunChange,
    label: id => options.starts.descriptors.resolve(id)?.label ?? "workflow" });
  const watcher = options.watchStore === undefined ? undefined : createAssistantRunWatcher({ store: options.watchStore, atomic, clock: service.clock, changed: changes.changed,
    assertCurrent: () => { service.owner(); },
    run: id => { const read = options.starts.runs.read(id); return read.state === 'present' && read.disposition === 'live' ? read.run : undefined; },
    batch: id => database.withAuthorityReadSnapshot(() => database.authority.runs.listBySession(id)),
    label: id => options.starts.descriptors.resolve(id)?.label ?? id,
    append: (event, part, now) => history().appendRunWatch(event, part, now),
  });
  const { applyEdit, currentEdit } = editCommands(options);
  const assistant = createAssistantM1Service({ ...service, proposals, chains, atomic, changed: changes.changed, watchView: watcher?.view,
    ...(crossCheckPorts === undefined ? {} : { crossCheck: crossCheckPorts }),
    startedRunLabel: row => assistantRunLabel(row, () => options.starts.descriptors.resolve(row.envelope.workflow)?.label ?? row.envelope.workflow),
    history: () => {
      service.assertComposition?.();
      return history();
    },
    tools: approvalMode => ({ plugins: plugins(), sessions: sessions.forTurn(approvalMode),
      bindings: assistantValueBindings }) });
  return Object.freeze({ assistant, applyEdit, chains, watcher, changes,
    assertEffect(commandId: string, command?: CommandRequest): void {
      proposals.assertEffect(commandId, command);
      sessions.assertEffect(commandId, command);
      const activeEdit = currentEdit();
      if (command !== undefined && activeEdit?.commandId === commandId
        && canonicalJsonStringify(command) === canonicalJsonStringify(activeEdit)) return;
      if (command?.source.startsWith('assistant') === true && !store.hasRowCommand(commandId) && store.sessions.byCommand(commandId) === undefined) {
        throw new AssistantAuthorizationError('assistant-effect-not-authorized');
      }
    } });
}
