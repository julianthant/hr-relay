import { readPayPathFiling } from '../../../assistant/paypath-filing-evidence.js';
import { ucpathTransactionLookupWorkflow } from '../../../../workflows/ucpath-transaction-lookup/workflow.js';
import { assistantPersonTarget } from '../../../assistant/replies.js';
import { CrossDateSearchQuerySchema, SearchCoverageSchema } from '../../../../models/dashboard/search.js';
import { buildRunDetail, type RunDetailQueryDeps } from '../../../runs/queries/run-detail.js';
import type { CrossDateSearchQueryService } from '../../../runs/queries/search.js';
import { readSettings } from '../../../runtime/settings/settings-runtime.js';
import type { AuthorityDatabase } from '../../../storage/sqlite/authority-database.js';
import { type AssistantEditOwner } from '../../../assistant/applied-edits.js';
import type { AssistantPluginDeps } from '../../../assistant/plugins/registry.js';
import type { AssistantWorkflowFacts } from '../../../assistant/plugins/workflows/facts.js';
import type { NotificationWire } from '../../../../models/dashboard/notification-wire.js';
import type { WorkbookLibraryService } from '../../../workbooks/workbook-library-service.js';
import type { Clock } from '../../../../rules/time/clock.js';
import type { RunRecordService } from '../../../runs/lifecycle/run-record-service.js';
import type { RunRecord } from '../../../../models/run/record.js';
import { PersonLookupCanonicalInput, personLookupWorkflow } from '../../../../workflows/person-lookup/workflow.js';
import { ucpathCheckWorkflow } from '../../../../workflows/ucpath-check/workflow.js';
import { workStudyWorkflow } from '../../../../workflows/work-study/workflow.js';
import { directIdentifierDisplay } from '../../../../rules/redaction/redaction.js';
import { parseCanonicalInputSnapshot } from '../../../../models/workflow/canonical-input.js';
import { searchPartitionDay } from '../../../../models/dashboard/search-calendar.js';
import { EidSchema } from '../../../../rules/identity/ids.js';
import { AssistantToolRefusal } from '../../../assistant/plugins/plugin.js';
import { hasProtectedSubject, protectedSubjectDisplay } from '../../../runs/start/protected-input.js';
import { OnbaseLookupResult } from '../../../../models/systems/onbase/read-documents.js';
import { deriveSchemaHash, schemaBoundValueSchema } from '../../../../models/validation/schema-bound-value.js';
import { onbaseLookupWorkflow } from '../../../../workflows/onbase-lookup/workflow.js';
import { readSmartHrLookupResult, readUcpathCheckResult } from '../../../assistant/ucpath-check-evidence.js';

export function liveAssistantRun(runs: Pick<RunRecordService, 'read'>, runId: string): RunRecord | undefined {
  const found = runs.read(runId);
  return found.state === 'present' && found.disposition === 'live' && found.run.envelope.runId === runId ? found.run : undefined;
}

export function versionedAssistantRun(runs: Pick<RunRecordService, 'read'>, runId: string, version: number): RunRecord {
  const run = liveAssistantRun(runs, runId);
  if (run?.version !== version) throw new AssistantToolRefusal('ASSISTANT_READ_STALE');
  return run;
}

const onbaseLookupResultHash = deriveSchemaHash(OnbaseLookupResult, 'output');
const OnbaseLookupProof = schemaBoundValueSchema(OnbaseLookupResult, onbaseLookupResultHash);

export function readOnbaseLookupResult({ runResults }: Pick<AuthorityDatabase['authority'], 'runResults'>, run: RunRecord) {
  const { envelope, lifecycle, completion } = run;
  const unavailable = () => new AssistantToolRefusal('ASSISTANT_READ_UNAVAILABLE');
  if (envelope.workflow !== onbaseLookupWorkflow.id || envelope.descriptorVersion !== onbaseLookupWorkflow.version
    || envelope.dryRun || envelope.parent !== undefined || hasProtectedSubject(run.input.parsed.protectedBindings)) throw unavailable();
  if (lifecycle.state !== 'terminal' || lifecycle.outcome !== 'done') return null;
  const settled = runResults.getSettlement(envelope.runId, run.version)?.result;
  if (settled === undefined || completion?.kind !== 'done' || completion.resultDigest !== settled.resultDigest
    || settled.resultSchemaHash !== onbaseLookupResultHash) throw unavailable();
  const parsed = OnbaseLookupProof.safeParse(settled.result);
  if (!parsed.success) throw unavailable();
  return parsed.data.value;
}

function lookupEid(row: RunRecord): string | undefined {
  if (row.envelope.workflow !== personLookupWorkflow.id || (row.envelope.shape !== 'single' && row.envelope.shape !== 'operation-member')
    || hasProtectedSubject(row.input.parsed.protectedBindings)) return undefined;
  try {
    const input = parseCanonicalInputSnapshot(PersonLookupCanonicalInput, row.input.parsed);
    return input.mode === 'search' && 'emplId' in input ? input.emplId : undefined;
  } catch { throw new AssistantToolRefusal('ASSISTANT_READ_UNAVAILABLE'); }
}

export function assistantRunLabel(row: RunRecord, workflow: () => string): string {
  return protectedSubjectDisplay(row.input.parsed.protectedBindings, () => {
    const eid = lookupEid(row);
    return { title: `${workflow()}${row.runNumber === undefined ? '' : ` #${String(row.runNumber)}`}${eid === undefined ? '' : ` · EID ${directIdentifierDisplay(eid)}`}` };
  }).title;
}

export function liveWorkflowRuns(runs: Pick<RunRecordService, 'list'>, workflow: string): RunRecord[] {
  const rows: RunRecord[] = [];
  let cursor: Parameters<RunRecordService['list']>[0]['cursor'];
  do {
    const page = runs.list({ workflow, disposition: 'live', limit: 1000, ...(cursor === undefined ? {} : { cursor }) });
    if (page.state !== 'listed') throw new AssistantToolRefusal('ASSISTANT_READ_STALE');
    rows.push(...page.rows);
    cursor = page.cursor;
    if (cursor !== undefined && rows.length >= SearchCoverageSchema.shape.candidateLimit.value) throw new AssistantToolRefusal('ASSISTANT_LIMIT');
  } while (cursor !== undefined);
  return rows;
}

function lookupRuns(options: Parameters<typeof createAssistantPluginDeps>[0], eid: string, label: (row: RunRecord) => string) {
  const exact = EidSchema.parse(eid), matches = liveWorkflowRuns(options.runs, personLookupWorkflow.id).filter(row => lookupEid(row) === exact);
  return matches.sort((a, b) => Date.parse(b.envelope.enqueuedAt) - Date.parse(a.envelope.enqueuedAt) || a.envelope.runId.localeCompare(b.envelope.runId))
    .map(row => ({ runId: row.envelope.runId, version: row.version, day: searchPartitionDay(new Date(row.envelope.enqueuedAt)),
      status: row.lifecycle.state === 'terminal' ? row.lifecycle.outcome : row.lifecycle.state, label: label(row) }));
}

function readWhileCurrent<T>(options: Readonly<{ assertCurrent(): void }>, read: () => T): T {
  options.assertCurrent();
  const value = read();
  options.assertCurrent();
  return value;
}

export function createAssistantPluginDeps(options: Readonly<{
  database: Pick<AuthorityDatabase, 'authority' | 'withAuthorityReadSnapshot'>;
  runDetail: RunDetailQueryDeps;
  runs: Pick<RunRecordService, 'list' | 'read'>;
  search: () => CrossDateSearchQueryService;
  notifications: () => { snapshot(actor: string): readonly NotificationWire[] };
  workbooks: () => Pick<WorkbookLibraryService, 'catalog' | 'read' | 'types'>;
  attachment: AssistantPluginDeps['attachment'];
  edits?: AssistantEditOwner;
  clock?: Clock;
  facts: () => AssistantWorkflowFacts;
  assertCurrent(): void;
}>): AssistantPluginDeps {
  const current = <T>(read: () => T): T => readWhileCurrent(options, read);
  const { clock } = options;
  const label = (row: RunRecord) => assistantRunLabel(row, () => options.facts().facts.find(fact => fact.id === row.envelope.workflow)?.label ?? row.envelope.workflow);
  return {
    findLookupRuns: eid => current(() => options.database.withAuthorityReadSnapshot(() => lookupRuns(options, eid, label))),
    runReferenceLabel: (runId, expectedVersion) => current(() => options.database.withAuthorityReadSnapshot(() => {
      const current = options.runs.read(runId);
      if (current.state !== 'present' || current.disposition !== 'live' || current.run.version !== expectedVersion) throw new AssistantToolRefusal('ASSISTANT_READ_STALE');
      return label(current.run);
    })),
    navigationPerson: (runId, expectedVersion) => current(() => options.database.withAuthorityReadSnapshot(() => {
      const result = options.runs.read(runId);
      if (result.state !== 'present' || result.disposition !== 'live' || result.run.envelope.runId !== runId ||
        expectedVersion !== undefined && result.run.version !== expectedVersion) throw new AssistantToolRefusal('ASSISTANT_READ_STALE');
      return assistantPersonTarget(result.run);
    })),
    search: query => current(() => options.search().search(CrossDateSearchQuerySchema.parse(query))),
    runDetail: runId => current(() => buildRunDetail(options.runDetail, runId)),
    ucpathCheckResult: (runId, expectedVersion) => current(() => options.database.withAuthorityReadSnapshot(() =>
      readUcpathCheckResult(options.database.authority, versionedAssistantRun(options.runs, runId, expectedVersion), ucpathCheckWorkflow))),
    payPathFiling: (runId, expectedVersion, target) => current(() => options.database.withAuthorityReadSnapshot(() =>
      readPayPathFiling(workStudyWorkflow, options.database.authority, versionedAssistantRun(options.runs, runId, expectedVersion), target))),
    smartHrLookupResult: (runId, expectedVersion) => current(() => options.database.withAuthorityReadSnapshot(() =>
      readSmartHrLookupResult(options.database.authority, versionedAssistantRun(options.runs, runId, expectedVersion), ucpathTransactionLookupWorkflow))),
    onbaseLookupResult: (runId, expectedVersion) => current(() => options.database.withAuthorityReadSnapshot(() =>
      readOnbaseLookupResult(options.database.authority, versionedAssistantRun(options.runs, runId, expectedVersion)))),
    notifications: actor => current(() => options.notifications().snapshot(actor)),
    workbooks: () => { const library = options.workbooks();
      return { catalog: () => current(() => library.catalog()), read: libraryId => current(() => library.read(libraryId)), types: () => current(() => library.types()) }; },
    attachment: (conversationId, id) => current(() => options.attachment(conversationId, id)),
    settings: () => current(() => options.database.withAuthorityReadSnapshot(() => readSettings(options.database.authority).settings)),
    ...(options.edits === undefined ? {} : { edits: options.edits,
      settingsRecord: () => current(() => options.database.withAuthorityReadSnapshot(() => readSettings(options.database.authority))) }),
    ...(clock === undefined ? {} : { appliedEdits: { clock, list: (since: string) => current(() => options.database.authority.assistantAppliedEdits.list(since)) } }),
    facts: options.facts,
  };
}
