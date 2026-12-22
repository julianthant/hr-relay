import { randomUUID } from 'node:crypto';
import { OnbaseLookupInput } from '../../../../models/systems/onbase/read-documents.js';
import type { RunRecord } from '../../../../models/run/record.js';
import type { CommandRequest, CommandResult } from '../../../../rules/commands/commands.js';
import { parseCommand } from '../../../../rules/commands/parse-command.js';
import { onbaseLookupWorkflow } from '../../../../workflows/onbase-lookup/workflow.js';
import { onbaseWorkflow } from '../../../../workflows/onbase/workflow.js';
import { ucpathCheckWorkflow } from '../../../../workflows/ucpath-check/workflow.js';
import type { CheckRuns } from '../../../assistant/check-batch.js';
import { readRelayFilingEvidence } from '../../../assistant/onbase-filing-evidence.js';
import type { AssistantM1ServiceOptions } from '../../../assistant/service.js';
import { readCrossCheckResult } from '../../../assistant/ucpath-check-evidence.js';
import type { WorksheetCheckPorts } from '../../../assistant/worksheet-check.js';
import type { RunRecordService } from '../../../runs/lifecycle/run-record-service.js';
import type { AuthorityDatabase } from '../../../storage/sqlite/authority-database.js';
import { liveAssistantRun, liveWorkflowRuns, readOnbaseLookupResult, versionedAssistantRun } from './assistant-reads.js';

export type AssistantCrossCheck = Readonly<{
  workbooks: WorksheetCheckPorts['workbooks'];
  cancel(command: CommandRequest): Promise<CommandResult>;
  filingRuns?: Parameters<typeof liveWorkflowRuns>[0] }>;
type RunChange = CheckRuns<unknown>['observe'];
type CheckOptions = Readonly<{
  service: Pick<AssistantM1ServiceOptions, 'owner' | 'clock' | 'actorId'>;
  database: Pick<AuthorityDatabase, 'authority' | 'withAuthorityReadSnapshot'>;
  starts: Readonly<{ runs: Pick<RunRecordService, 'read'> }>;
  crossCheck?: AssistantCrossCheck;
  onRunChange?: RunChange;
}>;

function checkRuns<Result>(options: CheckOptions, { crossCheck, observe }: Readonly<{ crossCheck: AssistantCrossCheck; observe: RunChange }>,
  workflowId: string, readResult: (run: RunRecord) => Result | null): CheckRuns<Result> {
  const { database, service, starts: { runs } } = options;
  return {
    observe,
    read(runId) {
      service.owner();
      return liveAssistantRun(runs, runId);
    },
    result: (runId, version) => database.withAuthorityReadSnapshot(() => {
      service.owner();
      return readResult(versionedAssistantRun(runs, runId, version));
    }),
    async cancel(run) {
      service.owner();
      const runId = run.envelope.runId, current = liveAssistantRun(runs, runId);
      if (current === undefined || current.envelope.workflow !== workflowId || current.envelope.attempt !== run.envelope.attempt) return false;
      if (current.lifecycle.state === 'terminal' || current.cancelRequested === true) return true;
      const result = await crossCheck.cancel(parseCommand({ commandId: randomUUID(), requestedAt: service.clock.now().toISOString(), requestedBy: service.actorId,
        source: 'dashboard', family: 'run', type: 'cancel', target: { runId, expectedVersion: current.version } }));
      service.owner();
      const after = liveAssistantRun(runs, runId);
      return result.state === 'applied' || after?.lifecycle.state === 'terminal' || after?.cancelRequested === true;
    },
  };
}

function presenceEid(run: RunRecord): string | undefined {
  const input = OnbaseLookupInput.safeParse(run.input.parsed.value);
  return input.success && input.data.pageSha256 === undefined ? input.data.emplId : undefined;
}

const PRESENCE_STATE = { present: 'found', absent: 'not-found' } as const;
function presenceResult(database: CheckOptions['database'], run: RunRecord) {
  const result = readOnbaseLookupResult(database.authority, run);
  if (result === null) return null;
  return { state: result.state === 'present' || result.state === 'absent' ? PRESENCE_STATE[result.state] : 'uncertain' as const };
}

export function crossCheckFor(options: CheckOptions): WorksheetCheckPorts | undefined {
  const { database, service, crossCheck, onRunChange: observe } = options, filingRuns = crossCheck?.filingRuns;
  if (crossCheck === undefined || observe === undefined) return undefined;
  const source = { crossCheck, observe };
  return {
    clock: service.clock, workbooks: crossCheck.workbooks,
    ...(filingRuns === undefined ? {} : { filings: (eids: ReadonlySet<string>) => database.withAuthorityReadSnapshot(() => {
      service.owner();
      return readRelayFilingEvidence(liveWorkflowRuns(filingRuns, onbaseWorkflow.id), database.authority, eids);
    }) }),
    presence: { workflowId: onbaseLookupWorkflow.id, entry: (eid: string) => eid, admittedEid: presenceEid,
      runs: checkRuns(options, source, onbaseLookupWorkflow.id, run => presenceResult(database, run)) },
    runs: checkRuns(options, source, ucpathCheckWorkflow.id, run => readCrossCheckResult(database.authority, run, ucpathCheckWorkflow)),
  };
}
