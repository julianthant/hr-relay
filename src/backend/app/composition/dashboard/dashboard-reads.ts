import type { ProfileDatabaseBinding } from "../../../../models/profiles/profile.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { Fingerprint } from "../../../../rules/identity/ids.js";
import type { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import { historyArchivePath, readCopySeedSamples } from "../../../storage/sqlite/isolated-history-store.js";
import type { createTransactionHistory } from "../../../storage/sqlite/transaction-history.js";
import { READABLE_WORKFLOW_MODULES } from "../../registries/workflow-registry.js";
import type { composeActivity } from "./activity.js";
import { createCopySamples } from "./copy-samples.js";
import { composeNotificationReads } from "./notification-wiring.js";
import { composeQueueSummaries } from "./queue-summaries.js";
import { createOperatorProjection } from "./queue.js";

const readableDescriptors = { resolve: (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor };

interface DashboardReadInput {
  database: AuthorityDatabase;
  history: AuthorityDatabase;
  reader: RunRecordService;
  timeline: NonNullable<Parameters<typeof createOperatorProjection>[0]["timeline"]>;
  ledger: ReturnType<typeof createTransactionHistory>;
  reports: Pick<ReturnType<typeof composeActivity>["reports"], "read">;
  clock: Clock;
  stateRoot: string;
  appVersion: string;
  setHash: Fingerprint;
  binding: ProfileDatabaseBinding;
  readLanes?: DashboardReadLanes;
  snapshotWorkers?: () => readonly WorkerMemberView[];
  startupPending?: (workflowId: string) => boolean;
}

/** The queue, worker-card and notification readers the installed dashboard and the seeded preview share. */
export function composeDashboardReads(input: DashboardReadInput) {
  const { database, history, reader, clock, stateRoot, readLanes } = input;
  // A copy profile serves its sample runs and Sessions cards from the history archive; production never attaches one.
  const samples = history === database ? undefined : createCopySamples({
    stored: readCopySeedSamples(historyArchivePath(stateRoot), input.binding),
    realSlots: () => database.authority.workerSlots.list(),
    changed: () => { projection.reconcileWorkerAuthority(); },
  });
  const summaries = { ...composeQueueSummaries(history), activity: (from: string, to: string) => input.reports.read(from, to) };
  const servedReader = { read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader), summaries };
  const workerMembers = (): readonly WorkerMemberView[] => {
    const members = input.snapshotWorkers?.() ?? [];
    return samples === undefined ? members : [...members, ...samples.views()];
  };
  const projection = createOperatorProjection({ timeline: input.timeline, workerMembers,
    ...(input.startupPending === undefined ? {} : { workerStartupPending: input.startupPending }),
    stateRoot, clock, appVersion: input.appVersion, descriptorSetHash: input.setHash, ledger: input.ledger, database: history,
    descriptors: readableDescriptors, reader: servedReader, ...(readLanes === undefined ? {} : { readLanes }), ...(samples === undefined ? {} : { samples }) });
  return { samples, projection, workerMembers, notificationReads: composeNotificationReads(database, history) };
}
