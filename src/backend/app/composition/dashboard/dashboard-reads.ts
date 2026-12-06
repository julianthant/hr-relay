import type { ProfileDatabaseBinding } from "../../../../models/profiles/profile.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { Fingerprint } from "../../../../rules/identity/ids.js";
import type { IdFactory } from "../../../../rules/identity/identifiers.js";
import { createRunReadLaneReader } from "../../../runs/queries/item-attempt-history.js";
import { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import { historyArchivePath, readCopySeedSamples } from "../../../storage/sqlite/isolated-history-store.js";
import { createTransactionHistory } from "../../../storage/sqlite/transaction-history.js";
import { READABLE_WORKFLOW_MODULES } from "../../registries/workflow-registry.js";
import { composeActivity } from "./activity.js";
import { createCopySamples } from "./copy-samples.js";
import { composeNotificationReads } from "./notification-wiring.js";
import { composeQueueSummaries } from "./queue-summaries.js";
import { createOperatorProjection } from "./queue.js";
import { foldOnlyTimeline } from "./timeline-log-views.js";

const readableDescriptors = { resolve: (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor };

interface DashboardReadInput {
  database: AuthorityDatabase;
  history: AuthorityDatabase;
  clock: Clock;
  ids: IdFactory;
  stateRoot: string;
  appVersion: string;
  setHash: Fingerprint;
  binding: ProfileDatabaseBinding;
  descriptors: Parameters<typeof composeActivity>[0]["descriptors"];
  lifecycle?: RunRecordService;
  readLanes?: DashboardReadLanes;
  snapshotWorkers?: () => readonly WorkerMemberView[];
  startupPending?: (workflowId: string) => boolean;
}

export function composeDashboardReads(input: DashboardReadInput) {
  const { database, history, clock, stateRoot, appVersion, setHash, descriptors, readLanes } = input;
  const reader = input.lifecycle === undefined ? createRunReadLaneReader(history)
    : history === database ? input.lifecycle : new RunRecordService({
      database: history, clock, ids: input.ids, resolveDescriptor: descriptors.resolve,
      publishQueued: () => { throw new Error("isolated-history-read-only"); },
    });
  // Installed copies can serve an attached archive. A standalone preview reads only its seed database.
  const samples = history === database ? undefined : createCopySamples({
    stored: readCopySeedSamples(historyArchivePath(stateRoot), input.binding),
    realSlots: () => database.authority.workerSlots.list(),
    changed: () => { projection.reconcileWorkerAuthority(); },
  });
  const notificationReads = composeNotificationReads(database, history);
  const ledger = createTransactionHistory(history.authority);
  const lanes = readLanes === undefined ? {} : { readLanes };
  const activity = composeActivity({ database: history, clock, descriptors, ledger, ...lanes, readLogTiming: true });
  const summaries = { ...composeQueueSummaries(history), activity: (from: string, to: string) => activity.reports.read(from, to) };
  const servedReader = {
    read: reader.read.bind(reader), list: reader.list.bind(reader),
    withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader), summaries,
  };
  const workerMembers = (): readonly WorkerMemberView[] => {
    const members = input.snapshotWorkers?.() ?? [];
    return samples === undefined ? members : [...members, ...samples.views()];
  };
  const projection = createOperatorProjection({
    timeline: foldOnlyTimeline(history.authority.timelineEvents), workerMembers,
    ...(input.startupPending === undefined ? {} : { workerStartupPending: input.startupPending }),
    stateRoot, clock, appVersion, descriptorSetHash: setHash, ledger, database: history,
    descriptors: readableDescriptors, reader: servedReader, ...lanes, ...(samples === undefined ? {} : { samples }),
  });
  return { reader, samples, projection, workerMembers, notificationReads, ...activity };
}
