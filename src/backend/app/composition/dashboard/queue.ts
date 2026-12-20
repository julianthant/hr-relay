import { readFileSync } from "node:fs";
import { z } from "zod";
import { defineLaneRead, ReadSupersededError, type DashboardReadLanes, type LaneReadContext, type LaneWarmContext } from "../../../storage/sqlite/dashboard-read-host.js";
import { queueModelInputs, readQueueDay } from "../../../runs/projections/read-model/queue-view.js";
import type { QueueViewFactory } from "../../../storage/sqlite/read-model/model-lane.js";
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
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { createRunQueueProjection, type DashboardDayLane, type RunQueueProjection } from "../../../runs/projections/run-queue-projection.js";
import { descriptorSetHash, PUBLIC_WORKFLOW_DESCRIPTORS, publicWorkflowDescriptor, readableWorkflowDescriptor, workflowQueueCapabilities } from "../../registries/workflow-descriptors.js";
import { queryAssistantUsage } from "../../../assistant/usage-counts.js";
import { createTransactionHistory } from "../../../storage/sqlite/transaction-history.js";
import { composeQueueSummaries } from "./queue-summaries.js";
import { createOperatorQueueProjection, operatorAuthority, type OperatorProjectionInput } from "./operator-projection.js";

type ProjectionInput = Parameters<typeof createRunQueueProjection>[0];

const readableDescriptors: ProjectionInput["descriptors"] = { resolve: readableWorkflowDescriptor };
const laneAppVersion = (): string => z.object({ version: z.string().min(1) })
  .parse(JSON.parse(readFileSync(new URL("../../../../../package.json", import.meta.url), "utf8"))).version;
const LANE_DESCRIPTOR_SET_HASH = descriptorSetHash(PUBLIC_WORKFLOW_DESCRIPTORS.map(descriptor => descriptor.contractFingerprint));

interface LaneReplica {
  readonly projection: RunQueueProjection;
  readonly state: { at: Clock; facts: ProcessFacts; factsKey: string; };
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
  const projection = replicaProjection(history, context.start.stateRoot, state, { clock });
  const replica: LaneReplica = { projection, state };
  replicas.set(history, replica);
  return replica;
}

function replicaProjection(history: AuthorityDatabase, stateRoot: string, state: Pick<LaneReplica["state"], "facts">,
  { clock, model }: { clock: Clock; model?: Parameters<ReturnType<QueueViewFactory>>[0] }) {
  const reader = new RunRecordService({ database: history, clock, ids: systemIdFactory,
    publishQueued: () => { throw new Error("read-lane-write-refused"); }, resolveDescriptor: publicWorkflowDescriptor });
  const summaries = { ...composeQueueSummaries(history), activity: () => { throw new Error("read-lane-activity-unserved"); } };
  const source = { read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader), summaries };
  const authority = operatorAuthority({ database: history, reader, descriptors: readableDescriptors,
    workerMembers: () => state.facts.workers, workerStartupPending: workflowId => state.facts.startupPending.includes(workflowId),
    samples: {
      slots: () => state.facts.sampleSessions?.map(({ slot }) => slot) ?? [],
      leases: workerId => state.facts.sampleSessions?.find(({ slot }) => slot.workerId === workerId)?.leases,
    } });
  return createRunQueueProjection({
    assistantUsage: (from, to, generatedAt) => queryAssistantUsage(history, { from, to, generatedAt }),
    timeline: history.authority.timelineEvents, stateRoot, clock, appVersion: laneAppVersion(),
    descriptorSetHash: LANE_DESCRIPTOR_SET_HASH, ledger: createTransactionHistory(history.authority), queueCapabilities: workflowQueueCapabilities,
    descriptors: readableDescriptors, replica: true,
    ...(model === undefined ? { reader: source, authority } : queueModelInputs(model.entities, source, authority, model.dependencies)),
  });
}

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

export const createQueueView: QueueViewFactory = (history, stateRoot) => model => {
  const { key, queue, seq } = model;
  const day = LocalDateSchema.parse(key.slice("queue-day:".length).replace(/:rows$/u, ""));
  const facts = queue === undefined ? { workers: [], startupPending: [] } : admitProcessFacts(JSON.parse(queue.facts));
  const projection = replicaProjection(history, stateRoot, { facts }, { clock: systemClock, model });
  const builtAt = systemClock.nowMs();
  const validUntil = history.custody.nextDuoLeaseExpiry(builtAt);
  const value = history.dashboard.withDashboardQueueRead(() => projection.buildLaneDay(day, key.endsWith(":rows") ? true : undefined));
  value.f.position = seq;
  const partial = value.d.workerAuthority.state === "unavailable" || value.d.unavailableWorkerCards !== undefined;
  return { value, builtAt, partial, ...(Number.isFinite(validUntil) ? { validUntil } : {}) };
};

export const assistantSessionRead = defineLaneRead(import.meta.url, "assistant-session", {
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

function createDayLane(lanes: DashboardReadLanes, facts: ReturnType<typeof queueProcessFacts>): DashboardDayLane {
  const { model } = lanes;
  if (model === undefined) throw new Error("dashboard-queue-model-required");
  const slots = new Map<string, AbortController>();
  return { processRevision: () => facts().revision, async read(day, request) {
    if (request.slot === undefined || request.signal?.aborted === true) return readQueueDay(model, day, request, facts());
    const key = JSON.stringify([request.slot.subscriberId, request.slot.slot]);
    const owner = new AbortController();
    slots.get(key)?.abort(new ReadSupersededError());
    slots.set(key, owner);
    const signal = request.signal === undefined ? owner.signal : AbortSignal.any([owner.signal, request.signal]);
    try { return await readQueueDay(model, day, { ...request, signal }, facts()); }
    finally {
      if (slots.get(key) === owner) slots.delete(key);
      owner.signal.throwIfAborted();
    }
  } };
}

export function createOperatorProjection(input: OperatorProjectionInput & { readLanes?: DashboardReadLanes; queueFacts?: ReturnType<typeof queueProcessFacts>;
  samples?: Pick<CopySamples, "slots" | "leases" | "dayFacts"> }) {
  const { readLanes, queueFacts, ...projection } = input;
  if (readLanes === undefined) return createOperatorQueueProjection(projection);
  if (input.workerMembers === undefined) throw new Error("queue-day-lane-worker-members-required");
  return createOperatorQueueProjection({ ...projection,
    dayLane: createDayLane(readLanes, queueFacts ?? queueProcessFacts(input.workerMembers, input.workerStartupPending ?? (() => false), input.samples)) });
}
