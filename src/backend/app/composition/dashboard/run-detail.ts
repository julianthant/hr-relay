import type { LogWriter } from "../../../storage/events/log-writer.js";
import type { ReadModel } from "../../../storage/sqlite/read-model/read-model.js";
import type { ProcessFactsSchema } from "../../../runs/queries/run-detail/process-facts.js";
import { runDetailView } from "../../../runs/projections/read-model/run-detail-view.js";
import { readFileSync } from "node:fs";
import { systemClock } from "../../../../rules/time/clock.js";
import { descriptorSetHash, PUBLIC_WORKFLOW_DESCRIPTORS, readableWorkflowDescriptor, stepProofDescriptorOf } from "../../registries/workflow-descriptors.js";

import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { readLaneLogSources } from "../../../storage/sqlite/read-lane-admission.js";
import type { RunViewInput } from "../../../storage/sqlite/read-model/run-views.js";
import type { LaneReadContext } from "../../../storage/sqlite/dashboard-read-host.js";

import { buildRunDetail, type RunDetailQueryDeps } from "../../../runs/queries/run-detail.js";
import { defineRunDetailLaneRead, MissingLaneReceipt, type LaneComposeContext, type RunDetailLaneResources } from "../../../runs/queries/run-detail/read-lane.js";
import { gateNodeViewsOf, writeContractViewsOf, dataOriginViewsOf } from "./run-detail-descriptors.js";
import { createItemAttemptHistoryQuery, createRunReadLaneReader } from "../../../runs/queries/item-attempt-history.js";
import { createFailureResolutionQuery } from "../../../runs/queries/failure-resolution.js";
import { ProjectionDegradedError } from "../../../runs/commands/refusals.js";
import { createTransactionHistory } from "../../../storage/sqlite/transaction-history.js";
import { createOperatorQueueProjection } from "./operator-projection.js";
import { PackageVersionSchema } from "./package-version.js";

export function panelCoverageKey(database: AuthorityDatabase, writer: LogWriter, detail: RunDetailQueryDeps, model: ReadModel | undefined) {
  const position = model?.position();
  const retention = writer.retentionRevision();
  if (position?.state !== "live" || retention === undefined || database.hasOpenTransaction()) return undefined;
  return JSON.stringify([database.changeKey(), retention, position.generation, detail.workerMembers?.(), detail.operatorName?.()]);
}

let boundCancelledAnswerAudit: RunDetailQueryDeps["cancelledAnswerAudit"];

export function bindCancelledAnswerAudit(reader: NonNullable<RunDetailQueryDeps["cancelledAnswerAudit"]>) {
  boundCancelledAnswerAudit = reader;
}

export function createOperatorRunDetail(input: Pick<RunDetailQueryDeps,
  "stateRoot" | "projection" | "trust" | "captures" | "canonical" | "runReader" | "workerMembers" | "operatorName" | "cancelledAnswerAudit">
  & { database: AuthorityDatabase; timeline?: RunDetailQueryDeps["timeline"] }): RunDetailQueryDeps {
  const { stateRoot, projection, database, trust, captures, canonical, runReader } = input;
  const cancelledAnswerAudit = input.cancelledAnswerAudit ?? boundCancelledAnswerAudit;
  const identity = database.getMeta();
  const descriptors: RunDetailQueryDeps["descriptors"] = {
    resolve: (workflowId) => {
      const descriptor = detailDescriptors.resolve(workflowId);
      if (descriptor === undefined) return undefined;
      return {
        ...descriptor,
        gateNodes: gateNodeViewsOf(descriptor),
        writeContracts: writeContractViewsOf(descriptor),
        dataOrigins: dataOriginViewsOf({ descriptor }),
      };
    },
  };
  return {
    ...(input.workerMembers === undefined ? {} : { workerMembers: input.workerMembers }),
    ...(input.operatorName === undefined ? {} : { operatorName: input.operatorName }),
    ...(cancelledAnswerAudit === undefined ? {} : { cancelledAnswerAudit }),
    ...(identity.installationId === undefined || identity.profileId === undefined ? {} : { authorityIdentity: { installationId: identity.installationId, profileId: identity.profileId } }),
    ...(canonical === undefined ? {} : { canonical }),
    ...(runReader === undefined ? {} : { runReader }),
    ...(runReader === undefined ? {} : { itemAttemptHistory: createItemAttemptHistoryQuery({ database, reader: runReader, descriptors }) }),
    timeline: input.timeline ?? database.authority.timelineEvents,
    stateRoot,
    projection,
    clock: systemClock,
    authority: {
      delegationWait: runId => database.authority.dependencies.waitState(runId),
      getRun: (runId) => database.authority.runs.get(runId),
      readRunResult: runId => database.authority.runResults.get(runId),
      readReplayEvent: (eventId, runId) => database.authority.timelineEvents.get(eventId, runId),
      latestCheckpoint: (workflowId, itemId, nodeId, runId) =>
        database.authority.runCheckpoints.latest(workflowId, itemId, nodeId, runId),
      listCheckpoints: (workflowId, itemId, runId) => database.authority.runCheckpoints.listByItem(workflowId, itemId, runId),
      getWriteIntent: (writeIntentId) => database.authority.writeIntents.get(writeIntentId),

      listGateResults: (runId) => database.authority.gateResults.listByRun(runId),
    },
    descriptors,
    privacyDescriptor: readableWorkflowDescriptor,

    ...(trust === undefined ? {} : { trust }),
    ...(captures === undefined ? {} : { captures }),
  };
}

export const detailDescriptors = { resolve: (id: string) => readableWorkflowDescriptor(id) ?? stepProofDescriptorOf(id) };

function laneTimeline(events: RunDetailQueryDeps["timeline"], log: ReturnType<LaneReadContext["logs"]["timeline"]>) {
  return { ...events, page: log.page, highWaterMark: log.highWaterMark, withReadSnapshot: log.withReadSnapshot };
}

function replayRunLogs(projection: Pick<ReturnType<typeof createOperatorQueueProjection>, "rebuildFromTimeline" | "logHealth" | "logPosition">, through: number | undefined): void {
  projection.rebuildFromTimeline();
  const health = projection.logHealth();
  if (health.state === "degraded") throw new ProjectionDegradedError(health.lastError ?? "run read lane projection is degraded");
  if (projection.logPosition() !== through) throw new ProjectionDegradedError("run read lane timeline position changed during replay");
}

function gateReader(input: RunViewInput, read: RunDetailQueryDeps["authority"]["listGateResults"]) {
  return (id: string) => (id === input.id ? input.entity : input.entities.runs.get(id))?.gates ?? read(id);
}

function runReplay(timeline: RunDetailQueryDeps["timeline"]) {
  let scope: string | undefined;
  let inSnapshot = false;
  return {
    timeline: { ...timeline, page: request => timeline.page({ ...request, runId: scope }) } satisfies RunDetailQueryDeps["timeline"],
    withSnapshot: <T>(read: () => T) => {
      scope = undefined;
      inSnapshot = true;
      try { return timeline.withReadSnapshot(read); }
      finally { inSnapshot = false; }
    },
    load(runId: string, projection: Parameters<typeof replayRunLogs>[0], through: number | undefined) {
      if (inSnapshot && scope === runId && projection.logPosition() === through && projection.logHealth().state !== "degraded") return;
      scope = runId;
      replayRunLogs(projection, through);
    },
  };
}

function composeRunReads({ native, history, start, logs }: LaneComposeContext, initialFacts: ReturnType<typeof ProcessFactsSchema.parse>):
  RunDetailLaneResources & { withSnapshot: <T>(read: () => T) => T } {
  let facts = initialFacts;
  let through: number | undefined;
  const { stateRoot } = start;
  const reader = createRunReadLaneReader(history);
  const { authority } = history;
  const timeline = laneTimeline(authority.timelineEvents, logs.timeline());
  const replay = runReplay(timeline);
  const projection = createOperatorQueueProjection({
    stateRoot, clock: systemClock, timeline: replay.timeline,
    appVersion: PackageVersionSchema.parse(JSON.parse(readFileSync(new URL("../../../../../package.json", import.meta.url), "utf8"))).version,
    descriptorSetHash: descriptorSetHash(PUBLIC_WORKFLOW_DESCRIPTORS.map(descriptor => descriptor.contractFingerprint)),
    ledger: createTransactionHistory(authority), database: history, descriptors: { resolve: readableWorkflowDescriptor }, reader, workerBaseline: "on-use",
  });
  const failureResolution = createFailureResolutionQuery(authority);
  const deps = createOperatorRunDetail({
    stateRoot, projection, database: history, timeline, runReader: reader, workerMembers: () => facts.workers, operatorName: () => facts.operatorName,
    canonical: { reader, database: history, descriptors: detailDescriptors },
    trust: {
      failureResolution, getFailure: failureResolution.getFailure,
      countFailuresByFingerprint: fingerprint => authority.failures.countByFingerprint(fingerprint),
      ...(history === native ? {} : { receiptAvailable: (id: string) =>
        authority.evidenceReceipts.findByRun(id) !== undefined || native.authority.runs.get(id) !== undefined }),
      ensureReceipt(id) {
        const receipt = authority.evidenceReceipts.findByRun(id);
        if (receipt === undefined) throw new MissingLaneReceipt();
        return receipt;
      },
    },
    captures: { runReader: reader, authority: authority.diagnosticBundles, artifactReader: {
      verify() { throw new Error("run-read-lane-capture-verification-refused"); },
      prepare() { throw new Error("run-read-lane-capture-verification-refused"); },
    } },
  });
  return {
    deps,
    withSnapshot: replay.withSnapshot,
    update(next, logsPosition) {
      facts = next;
      through = logsPosition;
    },
    forRun(runId, input) {
      replay.load(runId, projection, through);
      if (input === undefined) return deps;
      return { ...deps, authority: { ...deps.authority, listGateResults: gateReader(input, id => authority.gateResults.listByRun(id)) } };
    },
  };
}

export const runDetailLane = defineRunDetailLaneRead(import.meta.url, composeRunReads);

export function createRunDetailView(context: LaneComposeContext | Pick<LaneReadContext, "native" | "history" | "start" | "retain">) {
  const logs = "logs" in context ? context.logs : readLaneLogSources(context.start, 250, context.retain);
  const facts = { operatorName: "", workers: [] };
  const resources = composeRunReads({ ...context, logs }, facts);
  return { ...runDetailView(resources, buildRunDetail), withSnapshot: resources.withSnapshot };
}
