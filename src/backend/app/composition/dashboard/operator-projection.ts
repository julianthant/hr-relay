import { queuedCheckControl } from "../../../runs/lifecycle/held-write-recheck.js";
import { cancelledSave } from "../../../storage/sqlite/cancelled-save.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { hasUnreadableEnding } from "../../../storage/sqlite/write-answer-authority.js";
import { queueEarlierSave } from "../../../runs/queries/run-detail/failure-retry.js";
import { failedLaunchRetryAvailable } from "../../../runs/lifecycle/failed-launch.js";
import { aggregateMemberRetryAvailable, batchMemberRetryAvailable, resumeAwaitsRetriedMembers } from "../../../runs/queries/run-retry.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import type { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import type { CopySamples } from "./copy-samples.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { hasUnresolvedWrite } from "../../../runs/projections/queue-row-actions.js";
import { createRunQueueProjection, type DashboardDayLane } from "../../../runs/projections/run-queue-projection.js";
import { offeredOcrReview, readQueueRecordMembers } from "../../../runs/queries/ocr-record-members.js";
import { workflowQueueCapabilities } from "../../registries/workflow-descriptors.js";
import { queryAssistantUsage } from "../../../assistant/usage-counts.js";

type ProjectionInput = Parameters<typeof createRunQueueProjection>[0];
type ProjectionAuthority = ProjectionInput["authority"];
export const queueDaySnapshotRun: NonNullable<ProjectionAuthority["requiresDaySnapshot"]> = run =>
  run.envelope.workflow === "ocr" || run.envelope.continuation !== undefined || run.envelope.parent !== undefined;
function assistantRunLookup(database: AuthorityDatabase) {
  const commandsHint = database.changes.trackAuthorityTables(["commands"], "poll-hint");
  const validateCommands = database.changes.trackAuthorityTables(["commands"]);
  let assistantRuns: { revision: number; ids: ReadonlySet<string>; validated: boolean } | undefined;
  return (runId: string, validate: boolean): boolean => {
    const revision = commandsHint();
    if (revision !== undefined && assistantRuns?.revision === revision && (assistantRuns.validated || !validate)) return assistantRuns.ids.has(runId);
    if (validate) validateCommands();
    const ids = database.custody.assistantStartedRunIds();
    if (revision !== undefined) assistantRuns = { revision, ids, validated: validate };
    return ids.has(runId);
  };
}

function writeFacts(input: Parameters<typeof operatorAuthority>[0]): Pick<ProjectionAuthority,
  "needsSaveAnswer" | "queuedCheckControl" | "unreadableEnding" | "writeInFlight" | "writeUnresolved" | "requiresDaySnapshot" | "earlierSave" | "failedLaunchRetryAvailable" | "batchMemberRetryAvailable" | "aggregateMemberRetryAvailable"> {
  const { database, descriptors } = input;
  return {
    needsSaveAnswer: run => cancelledSave(database.authority, run) !== undefined,
    queuedCheckControl: run => queuedCheckControl(database.authority, run, descriptors.resolve(run.envelope.workflow)),
    unreadableEnding: run => hasUnreadableEnding(database.authority, run),
    writeInFlight: runId => database.authority.writeIntents.listByRun(runId).some(intent => intent.status === "attempting"),
    writeUnresolved: runId => hasUnresolvedWrite(database.authority.writeIntents.listByRun(runId)),
    requiresDaySnapshot: queueDaySnapshotRun,
    earlierSave: failure => queueEarlierSave(input, failure),
    failedLaunchRetryAvailable: run => failedLaunchRetryAvailable(database.authority, run, descriptors.resolve(run.envelope.workflow)),
    batchMemberRetryAvailable: run => batchMemberRetryAvailable(database.authority, run, descriptors.resolve(run.envelope.workflow), workflowQueueCapabilities(run.envelope.workflow)),
    aggregateMemberRetryAvailable: run => aggregateMemberRetryAvailable(database.authority, input.reader, run, id => descriptors.resolve(id)),
  };
}

function failedStarts(database: AuthorityDatabase, day: string) {
  return database.authority.commands.listStarts("refused").flatMap(request => {
    if (searchPartitionDay(new Date(request.requestedAt)) !== day) return [];
    const { workflowId, startPlanId } = request.target;
    const plan = database.authority.startPlans.get(startPlanId);
    const labels = workflowQueueCapabilities(workflowId)?.failedStartPeople;
    const people = plan?.workflowId === workflowId && plan.plannedBy === request.requestedBy ? plan.planned.flatMap(person => {
      if (!labels || person.input.protectedBindings?.length) return [person.title];
      return labels(person.input.value);
    }) : [];
    return [{ commandId: request.commandId, workflowId, status: "failed" as const, people }];
  });
}

export function operatorAuthority(input: Readonly<{ database: AuthorityDatabase; reader: Pick<RunRecordService, "read" | "list" | "withRunTreeSnapshot">;
  descriptors: ProjectionInput["descriptors"]; workerMembers?: () => readonly WorkerMemberView[]; workerStartupPending?: (workflowId: string) => boolean;
  samples?: Pick<CopySamples, "slots" | "leases"> }>): ProjectionAuthority {
  const { database, descriptors } = input;
  const changeKey = database.changes.trackAuthorityTables(["runs", "run_batches", "worker_pools"], "poll-hint");
  const assistantStarted = assistantRunLookup(database);
  const workerTablesKey = database.changes.trackAuthorityTables(["run_batches", "worker_pools"], "poll-hint");
  return {
    resumeAwaitsRetriedMembers: runId => resumeAwaitsRetriedMembers(database.authority, runId),
    failedStarts: day => failedStarts(database, day),
    queueParents: envelopes => database.authority.dependencies.parents(envelopes),
    recordMembers: (run, children) => database.withAuthorityReadSnapshot(() => readQueueRecordMembers({ repositories: database.authority, reader: input.reader },
      run, children, id => descriptors.resolve(id))),
    reviewAvailable: runId => database.withAuthorityReadSnapshot(() => {
      const current = input.reader.read(runId);
      if (current.state !== "present" || current.disposition !== "live") return false;
      if (descriptors.resolve(current.run.envelope.workflow) === undefined) return false;
      return offeredOcrReview(database.authority, input.reader, current.run, id => descriptors.resolve(id)) !== undefined;
    }),
    readRunResult: runId => database.authority.runResults.get(runId),
    readReplayEvent: (eventId, runId) => database.authority.timelineEvents.get(eventId, runId),
    listCheckpoints: (workflowId, itemId, runId) => database.authority.runCheckpoints.listByItem(workflowId, itemId, runId),
    listGateResults: runId => database.authority.gateResults.listByRun(runId),
    runStateFacts: database.authority.runStateFacts,
    listWorkerSlots: () => database.authority.workerSlots.list(),
    ...(input.samples === undefined ? {} : { listSampleWorkerSlots: input.samples.slots }),
    listWorkerRuns: workerId => database.authority.runs.listByWorker(workerId),
    ...(input.workerMembers === undefined ? {} : { workerMembers: input.workerMembers }),
    ...(input.workerStartupPending === undefined ? {} : { workerStartupPending: input.workerStartupPending }),
    heldDuoLeases: workerId => input.samples?.leases(workerId) ?? database.custody.heldDuoLeases(workerId),
    listWorkerPools: () => database.authority.workerPools.list(),
    listRunBatches: () => database.authority.runSessions.list(),
    getRunBatch: (id) => database.authority.runSessions.get(id),
    getFailure: (failureId) => database.authority.failures.get(failureId),
    ...writeFacts(input),
    changeKey, workerTablesKey,
    checkDaySources: (day, previous) => database.dashboard.checkQueueDaySources(day, previous),
    nextDuoLeaseExpiry: nowMs => database.custody.nextDuoLeaseExpiry(nowMs),
    delegationWait: (runId, view) => database.authority.dependencies.waitState(runId, view),
    getReceipt: (runId) => database.authority.evidenceReceipts.findByRun(runId),
    canonicalPerson: (runId) => database.custody.canonicalPerson(runId),
    startedByAssistant: (runId, read = "served") => assistantStarted(runId, read === "served"),
    latestCheckpoint: (workflowId, itemId, nodeId, runId) =>
      database.authority.runCheckpoints.latest(workflowId, itemId, nodeId, runId),
  };
}

export type OperatorProjectionInput = Omit<ProjectionInput, "authority" | "timeline" | "assistantUsage" | "dayLane" | "replica"> & {
  database: AuthorityDatabase; workerMembers?: () => readonly WorkerMemberView[]; timeline?: ProjectionInput["timeline"];
  workerStartupPending?: (workflowId: string) => boolean; reader: Pick<RunRecordService, "read" | "list" | "withRunTreeSnapshot">;
  samples?: Pick<CopySamples, "slots" | "leases">;
};

export function createOperatorQueueProjection(input: OperatorProjectionInput & { dayLane?: DashboardDayLane }) {
  const { stateRoot, clock, appVersion, descriptorSetHash: setHash, ledger, database, descriptors } = input;
  return createRunQueueProjection({
    assistantUsage: (from, to, generatedAt) => queryAssistantUsage(database, { from, to, generatedAt }),
    timeline: input.timeline ?? database.authority.timelineEvents,
    stateRoot,
    clock,
    appVersion,
    descriptorSetHash: setHash,
    ledger,
    reader: input.reader,
    queueCapabilities: workflowQueueCapabilities,
    authority: operatorAuthority({ database, reader: input.reader, descriptors,
      ...(input.workerMembers === undefined ? {} : { workerMembers: input.workerMembers }),
      ...(input.workerStartupPending === undefined ? {} : { workerStartupPending: input.workerStartupPending }),
      ...(input.samples === undefined ? {} : { samples: input.samples }) }),
    descriptors,
    ...(input.dayLane === undefined ? {} : { dayLane: input.dayLane }),
    ...(input.workerBaseline === undefined ? {} : { workerBaseline: input.workerBaseline }),
  });
}
