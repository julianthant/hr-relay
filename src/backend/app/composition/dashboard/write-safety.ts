import type { DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import type { LogWriter } from "../../../storage/events/log-writer.js";
import type { WorkflowDescriptorResolver } from "../../../runs/commands/run-command-context.js";
import { runContinuationPort } from "../../../runs/lifecycle/run-record-service.js";
import { createWriteResolutionExecutor } from "../../../runtime/writes/write-recovery.js";
import { createContentAddressedArtifactWriter, inspectArtifactDeletionFile } from "../../../storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../../storage/artifacts/server-verified-artifact-reader.js";
import type { createOperatorProjection } from "./queue.js";
import { cancelledAnswerAudit } from "../../../runs/commands/command-kernel.js";
import { createOperatorRunDetail, detailDescriptors, runDetailLane } from "./run-detail.js";
import type { DashboardRuntimeResources } from "./runtime-resources.js";
import { createTrustReadDependencies, resolveDashboardRunReceipt } from "./trust.js";
import { bindRunDetailReadLane } from "../../../runs/queries/run-detail/read-lane.js";
import type { RunDetailQueryDeps } from "../../../runs/queries/run-detail.js";

import type { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";

export function prepareWriteSafety(input: Pick<DashboardRuntimeResources, "admission" | "lifecycle" | "ids"> & { readableDescriptors: WorkflowDescriptorResolver }) {
  const { admission, lifecycle, readableDescriptors, ids } = input;

  const writeResolution = createWriteResolutionExecutor({
    continuation: runContinuationPort(lifecycle),
    descriptors: readableDescriptors,
    ids,
  });

  const artifacts = createContentAddressedArtifactWriter({
    admission,
  });
  return { writeResolution, artifacts };
}

export function composeWriteSafety(input: Pick<DashboardRuntimeResources, "admission" | "database" | "lifecycle" | "stateRoot"> & {
  history: AuthorityDatabase; reader: RunRecordService; projection: ReturnType<typeof createOperatorProjection>;
  workerMembers: () => readonly WorkerMemberView[]; operatorName: () => string | undefined;
  artifactReader: ReturnType<typeof createServerVerifiedArtifactReader>;
  readLanes?: DashboardReadLanes; waitForRunLogs?: LogWriter["waitForRunLogs"];
  timeline?: RunDetailQueryDeps["timeline"] }) {
  const { admission, database, lifecycle, stateRoot, projection, workerMembers, operatorName, artifactReader } = input;
  const trustReads = createTrustReadDependencies({ database, artifactReader, reader: lifecycle });
  const { history, reader } = input;
  const historicalReads = history === database ? trustReads : createTrustReadDependencies({ database: history, artifactReader, reader });
  const detailTrust = history === database ? trustReads.trust : {
    ...historicalReads.trust,
    receiptAvailable: (id: string) => database.authority.runs.get(id) !== undefined || history.authority.evidenceReceipts.findByRun(id) !== undefined,
    ensureReceipt: (id: string) => {
      const receipt = resolveDashboardRunReceipt(database, history, trustReads.trust, id);
      if (receipt === undefined) throw new Error("isolated-history-receipt-missing");
      return receipt;
    },
  };
  const { timeline } = input;
  const runDetailDeps = createOperatorRunDetail({
    stateRoot, projection, database: history, ...(timeline === undefined ? {} : { timeline }),
    workerMembers, operatorName, runReader: reader,
    canonical: { reader, database: history, descriptors: detailDescriptors, verifyOcrRerunPdf: ref => { inspectArtifactDeletionFile(admission, ref); } },
    trust: detailTrust, cancelledAnswerAudit,
    captures: { ...historicalReads.captures, withReadProof: read => admission.machine.withDashboardReadProof(read) },
  });
  if (input.readLanes !== undefined) bindRunDetailReadLane(runDetailDeps, input.readLanes, runDetailLane, input.waitForRunLogs);

  return { trustReads, runDetailDeps };
}
