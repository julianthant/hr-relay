import type { ProcessFactsSchema } from "../../../runs/queries/run-detail/process-facts.js";
import { runDetailView } from "../../../runs/projections/read-model/run-detail-view.js";
import { readFileSync } from "node:fs";
import { systemClock } from "../../../../rules/time/clock.js";
import { DESCRIPTORS, READABLE_WORKFLOW_MODULES, descriptorSetHash } from "../../registries/workflow-registry.js";
import { stepProofDescriptorOf, stepProofModuleOf } from "../../registries/step-proof-modules.js";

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
import { createOperatorProjection } from "./queue.js";
import { PackageVersionSchema } from "./runtime-contracts.js";

export function createOperatorRunDetail(input: Pick<RunDetailQueryDeps, "stateRoot" | "projection" | "trust" | "captures" | "canonical" | "runReader" | "workerMembers" | "operatorName"> & { database: AuthorityDatabase; timeline?: RunDetailQueryDeps["timeline"] }): RunDetailQueryDeps {
  const { stateRoot, projection, database, trust, captures, canonical, runReader } = input;
  const identity = database.getMeta();
  const descriptors: RunDetailQueryDeps["descriptors"] = {
    resolve: (workflowId) => {
      const module = READABLE_WORKFLOW_MODULES.find((candidate) => candidate.descriptor.id === workflowId)
        ?? stepProofModuleOf(workflowId);
      if (module === undefined) return undefined;
      const { descriptor } = module;
      return {
        ...descriptor,
        gateNodes: gateNodeViewsOf(descriptor),
        writeContracts: writeContractViewsOf(descriptor),
        dataOrigins: dataOriginViewsOf(module),
      };
    },
  };
  return {
    ...(input.workerMembers === undefined ? {} : { workerMembers: input.workerMembers }),
    ...(input.operatorName === undefined ? {} : { operatorName: input.operatorName }),
    ...(identity.installationId === undefined || identity.profileId === undefined ? {} : { authorityIdentity: { installationId: identity.installationId, profileId: identity.profileId } }),
    ...(canonical === undefined ? {} : { canonical }),
    ...(runReader === undefined ? {} : { runReader }),
    ...(runReader === undefined ? {} : { itemAttemptHistory: createItemAttemptHistoryQuery({ database, reader: runReader, descriptors }) }),
    timeline: input.timeline ?? database.authority.timelineEvents,
    stateRoot,
    projection,
    authority: {
      delegationWait: runId => database.authority.dependencies.waitState(runId),
      getRun: (runId) => database.authority.runs.get(runId),
      latestCheckpoint: (workflowId, itemId, nodeId, runId) =>
        database.authority.runCheckpoints.latest(workflowId, itemId, nodeId, runId),
      listCheckpoints: (workflowId, itemId, runId) => database.authority.runCheckpoints.listByItem(workflowId, itemId, runId),
      getWriteIntent: (writeIntentId) => database.authority.writeIntents.get(writeIntentId),

      listGateResults: (runId) => database.authority.gateResults.listByRun(runId),
    },
    descriptors,

    ...(trust === undefined ? {} : { trust }),
    ...(captures === undefined ? {} : { captures }),
  };
}

const resolveWorkflow = (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor;
export const detailDescriptors = { resolve: (id: string) => resolveWorkflow(id) ?? stepProofDescriptorOf(id) };

function laneTimeline(events: RunDetailQueryDeps["timeline"], log: ReturnType<LaneReadContext["logs"]["timeline"]>) {
  return { ...events, page: log.page, highWaterMark: log.highWaterMark, withReadSnapshot: log.withReadSnapshot };
}

function replayRunLogs(projection: Pick<ReturnType<typeof createOperatorProjection>, "rebuildFromTimeline" | "logHealth" | "logPosition">, through: number | undefined): void {
  projection.rebuildFromTimeline();
  const health = projection.logHealth();
  if (health.state === "degraded") throw new ProjectionDegradedError(health.lastError ?? "run read lane projection is degraded");
  if (projection.logPosition() !== through) throw new ProjectionDegradedError("run read lane timeline position changed during replay");
}

function gateReader(input: RunViewInput, read: RunDetailQueryDeps["authority"]["listGateResults"]) {
  return (id: string) => (id === input.id ? input.entity : input.entities.runs.get(id))?.gates ?? read(id);
}

function composeRunReads({ native, history, start, logs }: LaneComposeContext, initialFacts: ReturnType<typeof ProcessFactsSchema.parse>): RunDetailLaneResources {
  let facts = initialFacts;
  let through: number | undefined;
  const { stateRoot } = start;
  const reader = createRunReadLaneReader(history);
  const { authority } = history;
  const timeline = laneTimeline(authority.timelineEvents, logs.timeline());
  let scope: string | undefined;
  const projection = createOperatorProjection({
    stateRoot, clock: systemClock,
    timeline: { ...timeline, page: request => timeline.page({ ...request, runId: scope }) },
    appVersion: PackageVersionSchema.parse(JSON.parse(readFileSync(new URL("../../../../../package.json", import.meta.url), "utf8"))).version,
    descriptorSetHash: descriptorSetHash(DESCRIPTORS.map(descriptor => descriptor.contractFingerprint)),
    ledger: createTransactionHistory(authority), database: history, descriptors: { resolve: resolveWorkflow }, reader, workerBaseline: "on-use",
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
    update(next, logsPosition) {
      facts = next;
      through = logsPosition;
    },
    forRun(runId, input) {
      scope = runId;
      replayRunLogs(projection, through);
      if (input === undefined) return deps;
      return { ...deps, authority: { ...deps.authority, listGateResults: gateReader(input, id => authority.gateResults.listByRun(id)) } };
    },
  };
}

export const runDetailLane = defineRunDetailLaneRead(import.meta.url, composeRunReads);

export function createRunDetailView(context: LaneComposeContext | Pick<LaneReadContext, "native" | "history" | "start" | "retain">) {
  const logs = "logs" in context ? context.logs : readLaneLogSources(context.start, 250, context.retain);
  const facts = { operatorName: "", workers: [] };
  return runDetailView(composeRunReads({ ...context, logs }, facts), buildRunDetail);
}
