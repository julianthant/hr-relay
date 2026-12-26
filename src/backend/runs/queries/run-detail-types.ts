import type { createFailureResolutionQuery } from "./failure-resolution.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { OperatorFieldDisplay } from "../../../models/workflow/presentation.js";
import type { RunRecordService } from "../lifecycle/run-record-service.js";
import type { GateResultRecord } from "../../../models/workflow/gates.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { CommandAuditRecord } from "../../../rules/commands/commands.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { ProofShape } from "../../../models/validation/proof-shape.js";
import type { RunQueueProjection } from "../projections/run-queue-projection.js";
import type { DiagnosticBundleQueryDeps } from "./diagnostic-bundle.js";
import type { ItemAttemptHistoryRequest, ItemAttemptHistoryResponse } from "../../../models/dashboard/item-attempt-history.js";
import type { ServedRunProjection } from "../projections/served-run-projection.js";
import type { Clock } from "../../../rules/time/clock.js";


export interface RunDetailTrustDeps {
  receiptAvailable?(runId: string): boolean;
  readonly failureResolution?: ReturnType<typeof createFailureResolutionQuery>;
  ensureReceipt(runId: string): RunEvidenceReceipt;
  getFailure(failureId: string): FailureRecord | undefined;
  countFailuresByFingerprint(fingerprint: string): number;
}



export interface RunDetailGateNodeView {
  readonly nodeId: string;
  readonly label: string;
  readonly dependsOn: readonly string[];
  readonly resultSchemaHash: string;
}

export interface RunDetailWriteContractView {
  readonly commitTaskId: string;
  readonly completionKind: "receipt" | "save-verify" | "upload-verify";
  readonly proofSchemaHash: string;
  readonly proof: ProofShape;
}


export interface RunDetailDataOriginView {
  readonly nodeId: string;
  readonly step: string;
  readonly taskId: string;
  readonly role?: "task" | "probe" | "prepare" | "commit" | "verify";
  readonly dir: "read" | "write";
  readonly system?: string;
  readonly freshness?: readonly Readonly<{
    fieldPath: string;
    maxAge: number | "unbounded";
    override: "forbidden" | "audited";
  }>[];
  readonly operatorFields?: readonly Readonly<{ label: string; kind: "input" | "output"; fieldPath: string; declaration?: string; display?: OperatorFieldDisplay }>[];
  readonly feeds: readonly Readonly<{ nodeId: string; label: string }>[];
}

export interface RunDetailDescriptorView {
  readonly version?: number;
  readonly contractFingerprint?: string;
  readonly subjectProjection?: AnyWorkflowDescriptor["subjectProjection"];
  readonly titleProjection?: AnyWorkflowDescriptor["titleProjection"];

  readonly nodes?: readonly Readonly<{ id: string }>[];
  readonly timeline?: readonly Readonly<{
    system?: string;
    key?: string;
    label: string;
    nodes: readonly Readonly<{ id: string; label: string }>[];
  }>[];
  readonly gateNodes?: readonly RunDetailGateNodeView[];

  readonly writeContracts?: readonly RunDetailWriteContractView[];
  readonly dataOrigins?: readonly RunDetailDataOriginView[];
  readonly capabilities?: Readonly<{
    editData?:
      | boolean
      | Readonly<{
        fields: readonly Readonly<{ nodeId: string; fieldPath: string; label: string }>[];
      }>;
  }>;
}

export type CanonicalRunReader = Pick<RunRecordService, "read" | "list" | "withRunTreeSnapshot">;

export interface RunDetailQueryDeps {
  readonly authorityIdentity?: Readonly<{ installationId: string; profileId: string }>;
  readonly workerMembers?: () => readonly import("../../runtime/workers/worker-pool.js").WorkerMemberView[];
  readonly operatorName?: () => string | undefined;
  readonly cancelledAnswerAudit?: (repositories: AuthorityRepositories, commandId: string) => CommandAuditRecord | undefined;
  readonly clock?: Pick<Clock, "now">;
  readonly itemAttemptHistory?: Readonly<{
    read(runId: string, request: ItemAttemptHistoryRequest): ServedRunProjection<ItemAttemptHistoryResponse>;
  }>;
  readonly runReader?: CanonicalRunReader;
  readonly canonical?: {
    readonly verifyOcrRerunPdf?: import("../start/standalone-ocr-rerun.js").VerifyOcrRerunPdf;
    readonly reader: Pick<RunRecordService, "read" | "list">;
    readonly database: Pick<AuthorityDatabase, "authority" | "withAuthorityReadSnapshot"> & { readonly runLifecycle?: Pick<AuthorityDatabase["runLifecycle"], "evidenceSchemaHash"> };
    readonly descriptors: {
      resolve(workflowId: string): AnyWorkflowDescriptor | undefined;
    };
  };
  readonly timeline: import("../../../models/events/timeline.js").TimelineRepository;
  readonly stateRoot: string;
  readonly projection: RunQueueProjection;
  readonly authority: {
    delegationWait?(runId: string): import("../../../models/run/summary.js").DelegationWaitState | null;
    getRun(runId: string): RunRecord | undefined;
    readRunResult?(runId: string): import("../../../models/run/result.js").RunResultRecord | undefined;
    readReplayEvent?(eventId: string, runId: string): import("../../../models/events/timeline.js").TimelineEventRecord | undefined;
    latestCheckpoint(
      workflowId: string,
      itemId: string,
      nodeId: string, runId?: string,
    ): RunCheckpointRecord | undefined;

    listCheckpoints(workflowId: string, itemId: string, runId?: string): readonly RunCheckpointRecord[];

    getWriteIntent(writeIntentId: string): WriteIntentRecord | undefined;

    listGateResults(runId: string): readonly GateResultRecord[];
  };
  readonly descriptors: {
    resolve(workflowId: string): RunDetailDescriptorView | undefined;
  };
  readonly trust?: RunDetailTrustDeps;
  readonly captures?: DiagnosticBundleQueryDeps & Readonly<{
    authority: DiagnosticBundleQueryDeps["authority"]
      & Pick<AuthorityRepositories["diagnosticBundles"], "listByRun">;
  }>;
}
