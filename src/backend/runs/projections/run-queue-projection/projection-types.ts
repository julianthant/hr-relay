import type { z } from "zod";
import type { ActivityReportWire } from "../../../../models/dashboard/activity.js";
import type { DashboardDayWire, QueueRecordMembers, QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import type { QueueParent } from "../../../../models/dashboard/queue-parent.js";
import type { DashboardDayPatchSchema } from "../../../../models/dashboard/subscription.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { RunSessionRecord } from "../../../../models/run/session.js";
import type { DelegationWaitState, RunSummary } from "../../../../models/run/summary.js";
import type { WorkerPoolRecord } from "../../../../models/run/worker-pool.js";
import type { WorkerSlotRecord } from "../../../../models/run/worker-slot.js";
import type { RunEvidenceReceipt } from "../../../../models/trust/evidence.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import type { RunCheckpointRecord } from "../../../../models/workflow/checkpoint.js";
import type { GateResultRecord } from "../../../../models/workflow/gates.js";
import type { BrowserSystemId, IsoInstant, ProjectionCursorSchema, RunId } from "../../../../rules/identity/ids.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../../storage/sqlite/authority-repositories.js";
import type { RunRecordService } from "../../lifecycle/run-record-service.js";
import type { ReplayEvidenceSource } from "../run-state-presentation.js";

export interface ServedSummaryQueries {
  withSnapshot<T>(read: () => T): T;
  dayCounts(fromDay: string, toDay: string): ReadonlyMap<string, number>;
  queue(input: { fromDay: string; toDay: string; limit: number; topLevel: boolean; workflow?: string; after?: { localDay: string; runId: string } }): {
    items: readonly { runId: string; localDay: string; shape: string; parent: QueueParent | null; title: string; status: QueueSurfaceWire["status"]; children: readonly { runId: string }[] }[];
    next: { localDay: string; runId: string } | null;
  };
  itemAttempts(day: string, items: readonly { workflowId: string; itemId: string }[]): readonly RunRecord[];
  activity(from: string, to: string): ActivityReportWire;
}

type CheckQueueDaySources = AuthorityDatabase["dashboard"]["checkQueueDaySources"];

export interface QueueProjectionReadDeps {
  readonly reader: Pick<RunRecordService, "read" | "list" | "withRunTreeSnapshot"> & { readonly summaries?: ServedSummaryQueries; readonly dayRuns?: (day: string) => readonly RunRecord[] };
  readonly authority: ReplayEvidenceSource & {
    earlierSave?(failure: FailureRecord): { runId?: string; blocksRetry: boolean };
    batchMemberRetryAvailable?(run: RunRecord): boolean;
    aggregateMemberRetryAvailable?(run: RunRecord): boolean;
    standaloneReadingRecovery?(run: RunRecord): { retry: boolean; message: string | undefined } | undefined;
    resumeAwaitsRetriedMembers?(runId: string): boolean;
    failedStarts?(day: string): NonNullable<DashboardDayWire["failedStarts"]>;
    queueParents(envelopes: readonly RunRecord["envelope"][]): ReadonlyMap<string, QueueParent | null>;
    readonly requiresDaySnapshot?: (run: RunRecord) => boolean;
    delegationWait?(runId: string): DelegationWaitState | null;
    reviewAvailable?(runId: string): boolean;
    recordMembers?(run: RunRecord, children: readonly RunRecord[]): QueueRecordMembers | undefined;
    listCheckpoints(workflowId: string, itemId: string, runId?: string): readonly RunCheckpointRecord[];
    listGateResults(runId: string): readonly GateResultRecord[];
    runStateFacts: Pick<AuthorityRepositories["runStateFacts"], "list" | "lastClaim" | "changes">;

    listWorkerSlots?(): readonly WorkerSlotRecord[];
    listSampleWorkerSlots?(): readonly WorkerSlotRecord[];
    listWorkerRuns?(workerId: string): readonly RunRecord[];
    workerMembers?(): readonly WorkerMemberView[];
    workerStartupPending?(workflowId: string): boolean;
    heldDuoLeases?(workerId: string): readonly { system: BrowserSystemId; since: IsoInstant }[];
    unreadableEnding?(run: RunRecord): boolean;
    writeInFlight?(runId: string): boolean;
    needsSaveAnswer?(run: RunRecord): boolean;
    writeUnresolved?(runId: string): boolean;
    changeKey?(): number | undefined;
    workerTablesKey?(): number | undefined;
    checkDaySources?: CheckQueueDaySources;
    nextDuoLeaseExpiry?(nowMs: number): number;

    listWorkerPools(): readonly WorkerPoolRecord[];
    listRunBatches(): readonly RunSessionRecord[];
    getRunBatch(batchId: string): RunSessionRecord | undefined;

    getFailure(failureId: string): FailureRecord | undefined;
    getReceipt(runId: string): RunEvidenceReceipt | undefined;

    canonicalPerson?(runId: string): RunSummary["person"];
    startedByAssistant?(runId: string, read?: "served" | "fold"): boolean;

    latestCheckpoint(
      workflowId: string,
      itemId: string,
      nodeId: string, runId?: string,
    ): RunCheckpointRecord | undefined;
  };
  readonly queueCapabilities?: (workflowId: string) => Readonly<{
    standaloneReadingRecovery?: boolean;
    sessionItemScope?: boolean;
    groupedBatchLayout?: boolean;
  }> | undefined;
  readonly descriptors: { resolve(workflowId: string): AnyWorkflowDescriptor | undefined };
}

export type QueueDaySources = Exclude<Parameters<CheckQueueDaySources>[1], number | undefined>;

export interface RunQueueProjectionHealth {
  readonly state: "live" | "degraded";
  readonly lastError?: string;
}

export type ProjectionCursor = z.infer<typeof ProjectionCursorSchema>;

export type RunQueueProjectionChange =
  | { readonly kind: "patch"; readonly cursor: ProjectionCursor; readonly position: number; readonly day: string; readonly patch: z.infer<typeof DashboardDayPatchSchema> }
  | { readonly kind: "snapshot"; readonly cursor: ProjectionCursor; readonly position: number;
      readonly statusCandidate?: { readonly day: string; readonly replacement: QueueSurfaceWire } }
  | { readonly kind: "generation"; readonly cursor: ProjectionCursor }
  | { readonly kind: "runs"; readonly runIds: readonly RunId[]; readonly position: number };

export type FoldCursor = { readonly state: "at"; readonly cursor: number } | { readonly state: "ahead" | "evicted" };

export interface CachedQueueDay {
  wire: DashboardDayWire;
  sources: QueueDaySources;
  workerKey: string;
  reusable: ReadonlySet<string>;
  builtAt: number;
  validUntil: number;
  cursor: string;
  refreshedRuns: Set<string>;
}

export interface QueueDayPatch {
  previous: CachedQueueDay;
  affected: ReadonlySet<string>;
  dayRunIds: readonly string[];
  countDays: readonly string[];
  sameWorkers: boolean;
}
