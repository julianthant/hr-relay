import { readFileSync } from "node:fs";
import { z } from "zod";
import { initializeDashboardReadModel } from "../../src/backend/app/composition/dashboard/read-model.js";
import { createOperatorProjection } from "../../src/backend/app/composition/dashboard/queue.js";
import { composeQueueSummaries } from "../../src/backend/app/composition/dashboard/queue-summaries.js";
import { foldOnlyTimeline } from "../../src/backend/app/composition/dashboard/timeline-log-views.js";
import { DESCRIPTORS, descriptorSetHash, READABLE_WORKFLOW_MODULES, SERVER_REGISTRY } from "../../src/backend/app/registries/workflow-registry.js";
import { RunRecordService } from "../../src/backend/runs/lifecycle/run-record-service.js";
import type { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import type { DashboardReadLanes } from "../../src/backend/storage/sqlite/dashboard-read-host.js";
import { createTransactionHistory } from "../../src/backend/storage/sqlite/transaction-history.js";
import { systemIdFactory } from "../../src/rules/identity/identifiers.js";
import { systemClock } from "../../src/rules/time/clock.js";

const appVersion = () => z.object({ version: z.string().min(1) })
  .parse(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))).version;

export async function runModelStartupHandoff(input: { history: AuthorityDatabase; lanes: DashboardReadLanes; stateRoot: string }) {
  const { history, lanes, stateRoot } = input;
  if (lanes.model === undefined) throw new Error("read-lanes-model-missing");
  const reader = new RunRecordService({ database: history, clock: systemClock, ids: systemIdFactory,
    publishQueued: () => { throw new Error("read-lanes-startup-write-refused"); }, resolveDescriptor: id => SERVER_REGISTRY[id]?.descriptor });
  const summaries = { ...composeQueueSummaries(history), activity: () => { throw new Error("read-lanes-startup-activity-unserved"); } };
  const projection = createOperatorProjection({ database: history, stateRoot, clock: systemClock, appVersion: appVersion(),
    descriptorSetHash: descriptorSetHash(DESCRIPTORS.map(descriptor => descriptor.contractFingerprint)), ledger: createTransactionHistory(history.authority),
    descriptors: { resolve: id => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor },
    reader: { read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader), summaries },
    timeline: foldOnlyTimeline(history.authority.timelineEvents), workerMembers: () => [], readLanes: lanes, workerBaseline: "rebuild" });
  await initializeDashboardReadModel(lanes.model, projection);
  if (projection.health().state === "degraded") throw new Error("read-lanes-model-startup-degraded");
  return projection;
}
