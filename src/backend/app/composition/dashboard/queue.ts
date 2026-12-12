import { readFileSync } from "node:fs";
import { z } from "zod";
import { defineLaneRead, type DashboardReadLanes, type LaneReadContext, type LaneWarmContext } from "../../../storage/sqlite/dashboard-read-host.js";
import { aggregateMemberRetryAvailable, batchMemberRetryAvailable, resumeAwaitsRetriedMembers } from "../../../runs/queries/run-retry.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import { LocalDateSchema } from "../../../../rules/identity/ids.js";
import { AssistantSessionPartSchema } from "../../../../models/dashboard/assistant.js";
import { AssistantSessionReadSchema, readAssistantSession, type AssistantSessionRead } from "../../../assistant/replies.js";
import { AssistantToolRefusal } from "../../../assistant/plugins/plugin.js";
import { createRunReadLaneReader } from "../../../runs/queries/item-attempt-history.js";
import { admitProcessFacts, queueProcessFacts, type ProcessFacts } from "./queue-process-facts.js";
import { systemIdFactory } from "../../../../rules/identity/identifiers.js";
import { capturedInstantClock, systemClock, type Clock } from "../../../../rules/time/clock.js";
import { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import type { CopySamples } from "./copy-samples.js";
import { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { createRunQueueProjection, type DashboardDayLane, type RunQueueProjection } from "../../../runs/projections/run-queue-projection.js";
import { endedUnfinished, hostedOcrRun, offeredOcrReview, readQueueRecordMembers } from "../../../runs/queries/ocr-record-members.js";
import { DESCRIPTORS, descriptorSetHash, READABLE_WORKFLOW_MODULES, SERVER_REGISTRY, workflowQueueCapabilities } from "../../registries/workflow-registry.js";
import { queryAssistantUsage } from "../../../assistant/usage-counts.js";
import { createTransactionHistory } from "../../../storage/sqlite/transaction-history.js";
import { composeQueueSummaries } from "./queue-summaries.js";

type ProjectionInput = Parameters<typeof createRunQueueProjection>[0];
type ProjectionAuthority = ProjectionInput["authority"];
export const queueDaySnapshotRun: NonNullable<ProjectionAuthority["requiresDaySnapshot"]> = run => run.envelope.workflow === "ocr" || run.envelope.continuation !== undefined || run.envelope.parent !== undefined;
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

function operatorAuthority(input: Readonly<{ database: AuthorityDatabase; reader: Pick<RunRecordService, "read" | "list" | "withRunTreeSnapshot">;
  descriptors: ProjectionInput["descriptors"]; workerMembers?: () => readonly WorkerMemberView[]; workerStartupPending?: (workflowId: string) => boolean;
  samples?: Pick<CopySamples, "slots" | "leases"> }>): ProjectionAuthority {
  const { database, descriptors } = input;
  const changeKey = database.changes.trackAuthorityTables(["runs", "run_batches", "worker_pools"], "poll-hint");
  const assistantStarted = assistantRunLookup(database);
  const workerTablesKey = database.changes.trackAuthorityTables(["run_batches", "worker_pools"], "poll-hint");
  return {
    batchMemberRetryAvailable: run => batchMemberRetryAvailable(database.authority, run, descriptors.resolve(run.envelope.workflow), workflowQueueCapabilities(run.envelope.workflow)),
    aggregateMemberRetryAvailable: run => aggregateMemberRetryAvailable(database.authority, input.reader, run, id => descriptors.resolve(id)),
    resumeAwaitsRetriedMembers: runId => resumeAwaitsRetriedMembers(database.authority, runId),
    queueParents: envelopes => database.authority.dependencies.parents(envelopes),
    requiresDaySnapshot: queueDaySnapshotRun,
    recordMembers: (run, children) => database.withAuthorityReadSnapshot(() => readQueueRecordMembers({ repositories: database.authority, reader: input.reader },
      run, children, id => descriptors.resolve(id))),
    reviewAvailable: runId => database.withAuthorityReadSnapshot(() => {
      const current = input.reader.read(runId);
      if (current.state !== "present" || current.disposition !== "live") return false;
      if (descriptors.resolve(current.run.envelope.workflow) === undefined) return false;
      const ocr = current.run.envelope.workflow === "ocr" ? current.run : hostedOcrRun(database.authority, current.run);
      return ocr !== undefined && !endedUnfinished(current.run)
        && offeredOcrReview(database.authority, input.reader, ocr, id => descriptors.resolve(id)) !== undefined;
    }),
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
    writeInFlight: runId => database.authority.writeIntents.listByRun(runId).some(intent => intent.status === "attempting"),
    changeKey, workerTablesKey,
    checkDaySources: (day, previous) => database.dashboard.checkQueueDaySources(day, previous),
    nextDuoLeaseExpiry: nowMs => database.custody.nextDuoLeaseExpiry(nowMs),
    delegationWait: runId => database.authority.dependencies.waitState(runId),
    getReceipt: (runId) => database.authority.evidenceReceipts.findByRun(runId),
    canonicalPerson: (runId) => database.custody.canonicalPerson(runId),
    startedByAssistant: (runId, read = "served") => assistantStarted(runId, read === "served"),
    latestCheckpoint: (workflowId, itemId, nodeId, runId) =>
      database.authority.runCheckpoints.latest(workflowId, itemId, nodeId, runId),
  };
}

const readableDescriptors: ProjectionInput["descriptors"] = { resolve: id => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor };
const laneAppVersion = (): string => z.object({ version: z.string().min(1) })
  .parse(JSON.parse(readFileSync(new URL("../../../../../package.json", import.meta.url), "utf8"))).version;
const LANE_DESCRIPTOR_SET_HASH = descriptorSetHash(DESCRIPTORS.map(descriptor => descriptor.contractFingerprint));

interface LaneReplica {
  readonly projection: RunQueueProjection;
  readonly state: {
    at: Clock;
    facts: ProcessFacts;
    factsKey: string;
  };
}
const replicas = new WeakMap<AuthorityDatabase, LaneReplica>();

function laneReplica(context: LaneWarmContext): LaneReplica {
  const held = replicas.get(context.history);
  if (held !== undefined) return held;
  const { history } = context;
  const noFacts: ProcessFacts = { workers: [], startupPending: [] };
  const state: LaneReplica["state"] = { at: capturedInstantClock(new Date(context.nowMs).toISOString()), facts: noFacts, factsKey: QUIET_FACTS_KEY };
  const clock: Clock = Object.freeze({
    now: () => state.at.now(), nowMs: () => state.at.nowMs(), monotonicMs: () => systemClock.monotonicMs(), todayLocal: () => state.at.todayLocal(),
    timeOfDayCode: (at?: Date) => state.at.timeOfDayCode(at), fiscalYear: (at?: Date) => state.at.fiscalYear(at),
  });
  const reader = new RunRecordService({ database: history, clock, ids: systemIdFactory,
    publishQueued: () => { throw new Error("read-lane-write-refused"); }, resolveDescriptor: id => SERVER_REGISTRY[id]?.descriptor });
  const summaries = { ...composeQueueSummaries(history), activity: () => { throw new Error("read-lane-activity-unserved"); } };
  const projection = createRunQueueProjection({
    assistantUsage: (from, to, generatedAt) => queryAssistantUsage(history, { from, to, generatedAt }),
    timeline: history.authority.timelineEvents, stateRoot: context.start.stateRoot, clock, appVersion: laneAppVersion(),
    descriptorSetHash: LANE_DESCRIPTOR_SET_HASH, ledger: createTransactionHistory(history.authority), queueCapabilities: workflowQueueCapabilities,
    descriptors: readableDescriptors, replica: true,
    reader: { read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader), summaries },
    authority: operatorAuthority({ database: history, reader, descriptors: readableDescriptors,
      workerMembers: () => state.facts.workers, workerStartupPending: workflowId => state.facts.startupPending.includes(workflowId),
      samples: {
        slots: () => state.facts.sampleSessions?.map(({ slot }) => slot) ?? [],
        leases: workerId => state.facts.sampleSessions?.find(({ slot }) => slot.workerId === workerId)?.leases,
      } }),
  });
  const replica: LaneReplica = { projection, state };
  replicas.set(history, replica);
  return replica;
}

const QueueDayArgsSchema = z.strictObject({
  day: LocalDateSchema,
  omitMonthCounts: z.literal(true).optional(),
});

const QUIET_FACTS_KEY = "quiet";
const factsKeyOf = (facts: ProcessFacts): string => facts.workers.length === 0 && facts.startupPending.length === 0
  && (facts.sampleSessions?.length ?? 0) === 0 ? QUIET_FACTS_KEY : JSON.stringify(facts);

function replicaForRead(context: LaneReadContext): LaneReplica {
  const replica = laneReplica(context);
  replica.state.at = capturedInstantClock(new Date(context.nowMs).toISOString());
  const facts = admitProcessFacts(context.processFacts);
  const factsKey = factsKeyOf(facts);
  replica.state.facts = facts;
  if (factsKey !== replica.state.factsKey) {
    replica.state.factsKey = factsKey;
    replica.projection.processFactsChanged();
  }
  return replica;
}

export const queueDayRead = defineLaneRead(import.meta.url, "dashboard-queue-day", {
  lane: "navigation", priority: "interactive", processFacts: true, args: QueueDayArgsSchema, sourceProof: "per-read",
  prebuild(context) {
    const { projection, state } = laneReplica(context);
    context.history.dashboard.withDashboardQueueRead(() => {
      projection.ingestAuthority();
      projection.buildLaneDay(state.at.todayLocal(), true);
    });
  },
  run(context, { day, omitMonthCounts }) {
    const { projection } = replicaForRead(context);
    return context.history.dashboard.withDashboardQueueRead(() => {
      projection.ingestAuthority();
      const health = projection.health();
      if (health.state === "degraded") throw new Error(`queue-day-fold-degraded: ${health.lastError ?? "unknown"}`);
      return projection.buildLaneDay(day, omitMonthCounts);
    });
  },
});

const assistantSessionRead = defineLaneRead(import.meta.url, "assistant-session", {
  lane: "navigation", priority: "interactive", processFacts: true, args: AssistantSessionPartSchema, sourceProof: "per-read",
  run(context, part) {
    const { projection } = replicaForRead(context);
    const read = createRunReadLaneReader(context.native).read(part.runId);
    if (read.state !== "present") return null;
    const surface = projection.queueSurface(part.runId);
    if (surface === undefined) return null;
    const { run } = read, { lifecycle } = run;
    try {
      return { session: readAssistantSession(part, () => ({ run, surface })),
        interrupted: lifecycle.state === "terminal" && lifecycle.outcome === "interrupted" };
    } catch (error) {
      if (error instanceof AssistantToolRefusal) return null;
      throw error;
    }
  },
});

export function createAssistantSessionRead(lanes: Pick<DashboardReadLanes, "read">, ...inputs: Parameters<typeof queueProcessFacts>): AssistantSessionRead {
  const facts = queueProcessFacts(...inputs);
  return async (part, signal) => {
    const reply = await lanes.read(assistantSessionRead, part, { processFacts: facts(), ...(signal === undefined ? {} : { signal }) });
    const read = AssistantSessionReadSchema.parse(JSON.parse(reply.body));
    if (read !== null && read.session.runId !== part.runId) throw new Error("assistant-session-read-identity-mismatch");
    return read;
  };
}

function createDayLane(lanes: DashboardReadLanes, ...inputs: Parameters<typeof queueProcessFacts>): DashboardDayLane {
  const facts = queueProcessFacts(...inputs);
  return {
    processRevision: () => facts().revision,
    async read(day, { omitMonthCounts, monthCountsFollowup, ...request }) {
      const args = { day: LocalDateSchema.parse(day), ...(omitMonthCounts === true ? { omitMonthCounts } : {}) };
      const reply = await lanes.read(queueDayRead, args, { ...request,
        initialSnapshot: monthCountsFollowup === true ? undefined : true, processFacts: facts() });
      return { body: reply.body, processRevision: reply.position.processRevision };
    },
  };
}

export function createOperatorProjection(input: Omit<ProjectionInput, "authority" | "timeline" | "assistantUsage" | "dayLane" | "replica"> & { database: AuthorityDatabase; workerMembers?: () => readonly WorkerMemberView[];
  timeline?: ProjectionInput["timeline"];
  workerStartupPending?: (workflowId: string) => boolean; reader: Pick<RunRecordService, "read" | "list" | "withRunTreeSnapshot">;
  readLanes?: DashboardReadLanes;
  samples?: Pick<CopySamples, "slots" | "leases" | "dayFacts"> }) {
  const { stateRoot, clock, appVersion, descriptorSetHash: setHash, ledger, database, descriptors } = input;
  let dayLane: DashboardDayLane | undefined;
  if (input.readLanes !== undefined) {
    if (input.workerMembers === undefined) throw new Error("queue-day-lane-worker-members-required");
    dayLane = createDayLane(input.readLanes, input.workerMembers, input.workerStartupPending ?? (() => false), input.samples);
  }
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
    ...(dayLane === undefined ? {} : { dayLane }),
    ...(input.workerBaseline === undefined ? {} : { workerBaseline: input.workerBaseline }),
  });
}
