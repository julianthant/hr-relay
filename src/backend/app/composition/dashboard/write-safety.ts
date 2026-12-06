import type { DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import { createIntakeParser } from "../../../processing/spreadsheet/intake-parser.js";
import { type WriteResolutionExecutor } from "../../../runs/commands/write-resolution-command.js";
import { runContinuationPort } from "../../../runs/lifecycle/run-record-service.js";
import { createWriteResolutionExecutor } from "../../../runtime/writes/write-recovery.js";
import { createContentAddressedArtifactWriter } from "../../../storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../../storage/artifacts/server-verified-artifact-reader.js";
import { INTAKE_PROJECTIONS } from "../../registries/workflow-registry.js";
import type { createOperatorProjection } from "./queue.js";
import { createOperatorRunDetail, detailDescriptors, runDetailLane } from "./run-detail.js";
import type { prepareDashboardRuntime } from "./runtime-resources.js";
import { createTrustReadDependencies, resolveDashboardRunReceipt } from "./trust.js";
import { bindRunDetailReadLane, type RunDetailQueryDeps } from "../../../runs/queries/run-detail.js";

import type { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";

export function prepareWriteSafety(input: Pick<ReturnType<typeof prepareDashboardRuntime>, "database" | "admission" | "lifecycle" | "descriptors" | "ids">) {
  const { admission, lifecycle, descriptors, ids } = input;

  const writeResolution: WriteResolutionExecutor = createWriteResolutionExecutor({
    continuation: runContinuationPort(lifecycle),
    descriptors,
    ids,
  });

  const artifacts = createContentAddressedArtifactWriter({
    admission,
  });
  return { writeResolution, artifacts };
}

export function composeWriteSafety(input: Pick<ReturnType<typeof prepareDashboardRuntime>, "database" | "lifecycle" | "stateRoot"> & { history: AuthorityDatabase; reader: RunRecordService; projection: ReturnType<typeof createOperatorProjection>; workerMembers: () => readonly WorkerMemberView[]; operatorName: () => string; artifacts: ReturnType<typeof createContentAddressedArtifactWriter>; artifactReader: ReturnType<typeof createServerVerifiedArtifactReader>;
  /** Seam for the run detail, logs and run panel lane reads. */
  readLanes?: DashboardReadLanes; waitForLogBatch?: () => Promise<void>;
  /** Main-thread run detail's timeline: task spans and notes live only in timeline.db. */
  timeline?: RunDetailQueryDeps["timeline"] }) {
  const { database, lifecycle, artifacts, artifactReader } = input;
  const intakeParser = createIntakeParser({ artifacts });
  const intakeProjections = {
    resolve: (workflowId: string) => INTAKE_PROJECTIONS[workflowId],
  };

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
  const runDetailDeps = composeRunDetailReads({ ...input, trust: detailTrust, captures: historicalReads.captures });
  return { intakeParser, intakeProjections, trustReads, runDetailDeps };
}

export function composeRunDetailReads(input: Pick<RunDetailQueryDeps, "stateRoot" | "projection" | "timeline" | "trust" | "captures" | "workerMembers" | "operatorName">
  & { history: AuthorityDatabase; reader: RunRecordService; readLanes?: DashboardReadLanes; waitForLogBatch?: () => Promise<void> }): RunDetailQueryDeps {
  const { history, reader } = input;
  const detail = createOperatorRunDetail({ ...input, database: history, runReader: reader,
    canonical: { reader, database: history, descriptors: detailDescriptors } });
  if (input.readLanes !== undefined) bindRunDetailReadLane(detail, input.readLanes, runDetailLane, input.waitForLogBatch);
  return detail;
}
