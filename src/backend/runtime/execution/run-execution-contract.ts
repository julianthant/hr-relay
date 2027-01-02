import type { NamedOutputClaimCheck } from "../../storage/artifacts/artifact-sink.js";
import type { delegationAccountingExecution } from "../../storage/sqlite/delegation-retry-authority.js";
import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import type { RunClaimToken } from "../../../models/run/worker.js";
import type { GateSourceRuntime } from "../gates/gate-source-runtime.js";
import type { ContentAddressedArtifactWriter } from "../../../workflow-kit/artifacts.js";
import type { RunDiagnosticCapture } from "../../../workflow-kit/diagnostics.js";
import type { AnyTask, TaskLogger } from "../../../workflow-kit/task.js";
import type { TaskStoreRegistry } from "../../../workflow-kit/task-registry.js";
import type { AnyWorkflowDescriptor, descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import type { NoteTimelineWriter } from "../../storage/events/note-timeline-writer.js";
import type { BrowserAction } from "../../systems/browser-shared/action-notes.js";
import type { Fingerprint, IsoInstant, NodeId, TaskId } from "../../../rules/identity/ids.js";
import type { RunLifecycle, RunRecord } from "../../../models/run/record.js";
import type { RunPreviewStep, TerminalDependencyEvidence, TerminalNotRunReason } from "../../../models/run/result.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RuntimeFlowNode, RuntimeScope } from "../../../models/workflow/graph.js";
import type { planStepOmissions } from "../../../models/workflow/step-omission.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { RunStepFact } from "../../storage/sqlite/run-state-facts.js";
import type { MonotonicDeadlineScheduler } from "../scheduling/deadline-scheduler.js";
import type { runSpanPath, SpanEmitter } from "../../logs/span-emitter.js";
import type { RunMutationOutcome, WorkerRunLifecyclePort } from "../../runs/lifecycle/run-record-service.js";
import type { WorkerSessionManager } from "../workers/worker-sessions.js";
import type { RunProviderWiring } from "./run-execution-task.js";
import type { RunExecutionOutcome } from "./run-execution-outcome.js";
import type { WriteSequencer } from "./run-execution-write.js";

export interface RunExecutionAuthority {
  readonly runLifecycle?: Readonly<{ evidenceSchemaHash: EvidenceSchemaReader }>;
  readonly authority: Pick<AuthorityRepositories, "runCheckpoints" | "gateResults" | "artifactOutbox" | "timelineEvents" | "runResults" | "runStateFacts">
    & { readonly runs: Pick<AuthorityRepositories["runs"], "get"> }
    & Partial<Pick<AuthorityRepositories, "configSnapshots">>;
  afterAuthorityCommit(publish: () => void): void;
  withAuthorityTransaction?<Result>(work: (repositories: AuthorityRepositories) => Result): Result;
}

export type ChildRunRuntimeNode = Extract<RuntimeFlowNode, { kind: "child-run" }>;
export type TaskRuntimeNode = Extract<RuntimeFlowNode, { kind: "task" }>;

export interface ChildRunContext {
  readonly descriptor: AnyWorkflowDescriptor;
  readonly node: ChildRunRuntimeNode;
  readonly run: RunRecord;
  readonly claim: RunClaimToken;
  readonly scope: RuntimeScope;
  readonly signal: AbortSignal;
}

export interface ChildRunBatchContext extends Omit<ChildRunContext, "node" | "scope"> {
  readonly owner: Extract<RuntimeFlowNode, { kind: "child-run" | "parallel" }>;
  readonly leaves: readonly Pick<ChildRunContext, "node" | "scope">[];
}

export interface ChildRunExecutor {
  verifyRetainedChild?(context: ChildRunContext, evidence: Extract<TerminalDependencyEvidence, { state: "delegation-resolved" }>): void;
  executeChildRuns(context: ChildRunBatchContext): Promise<unknown>;
}
export interface RunArtifactProjector {
  projectOutbox(outboxIds: readonly string[], settleBatch?: () => void, assertNamedClaim?: NamedOutputClaimCheck): Promise<Readonly<{ projected: number }>>;
}

export interface RunExecutorDependencies {
  readonly inquiryReceipt?: import("../../systems/servicenow/driver-declaration.js").InquiryReceiptReader;
  readonly flushDiagnostics?: () => Promise<void>;
  readonly debugEvents?: Pick<ReturnType<typeof import("../../logs/debug-events.js").createDebugEventWriter>, "emit">;
  readonly publishCheckpoint?: (repositories: AuthorityRepositories, checkpoint: RunCheckpointRecord) => void;
  readonly lifecycle: WorkerRunLifecyclePort;
  readonly descriptor: AnyWorkflowDescriptor;
  readonly stores: TaskStoreRegistry;
  readonly authority: RunExecutionAuthority;
  readonly sessions: WorkerSessionManager;
  readonly emitter: SpanEmitter;
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly scheduler: MonotonicDeadlineScheduler;
  readonly taskDeadlineMs: number;
  readonly log: TaskLogger;
  readonly taskNotes?: Pick<NoteTimelineWriter, "emitRunLog" | "emitRunAction">;
  readonly retainCallback?: (identity: Readonly<{ runId: string; claimGeneration: number; attempt: number }>, operation: Promise<unknown>) => void;
  readonly writeSequencer?: WriteSequencer;
  readonly childRuns?: ChildRunExecutor;
  readonly gateSources?: GateSourceRuntime;
  readonly diagnostics?: RunDiagnosticCapture;

  readonly providers?: RunProviderWiring;

  readonly artifacts?: ContentAddressedArtifactWriter;
  readonly artifactProjector?: RunArtifactProjector;
}

export interface ClaimedRunInput {
  readonly run: unknown;
  readonly claim: unknown;
  readonly signal: AbortSignal;
}

type StartedStep = Extract<RunStepFact, { kind: "step-started" }>;
type TaskStepOutcome = "done" | "failed" | "cancelled";
type PendingTaskStep = Readonly<{
  fact: StartedStep;
  deliver?: (outcome: TaskStepOutcome, at: IsoInstant) => void;
}>;

export interface RunExecutionContext {
  readonly deps: RunExecutorDependencies;
  readonly input: ClaimedRunInput;
  readonly initial: RunRecord;
  readonly claim: RunClaimToken;
  readonly descriptor: AnyWorkflowDescriptor;
  readonly clock: Clock;
  readonly envelope: RunRecord["envelope"];
  readonly runId: RunRecord["envelope"]["runId"];
  readonly nodes: ReturnType<typeof descriptorRuntimeNodes>;
  readonly omissionPlan: ReturnType<typeof planStepOmissions>;
  readonly instant: () => IsoInstant;
  readonly getRun: () => RunRecord;
  readonly requireOriginalClaim: (current: RunRecord) => void;
  readonly pauseAtBoundary: () => void;
  readonly workerTransition: (current: RunRecord, lifecycle: RunLifecycle) => RunMutationOutcome;
  readonly transitionTo: (lifecycle: RunLifecycle, step?: PendingTaskStep) => Promise<RunRecord>;
  readonly retainTaskStep: (step: PendingTaskStep) => void;
  readonly taskStepPending: () => boolean;
  readonly finishTaskStep: (outcome: TaskStepOutcome) => void;
  readonly bindQueueRecords: (records: ReadonlyMap<string, RunCheckpointRecord>) => void;
  readonly finishWithRecord: (record: RunCheckpointRecord, finish: () => void) => void;
  readonly recordSteps: (...facts: readonly RunStepFact[]) => void;
  readonly runningLifecycle: (currentNodeId?: NodeId) => RunLifecycle;
  readonly runSpanIdentity: Readonly<{
    runId: RunRecord["envelope"]["runId"];
    attempt: RunRecord["envelope"]["attempt"];
    traceId: RunRecord["envelope"]["traceId"];
    spanPath: ReturnType<typeof runSpanPath>;
  }>;
  readonly drainBrowserActions: (spanPath: string, actions: readonly BrowserAction[], screenshotTaskId?: TaskId) => void;
  readonly emit: (event: Readonly<Record<string, unknown>>) => void;
  readonly checkCancellation: (current?: RunRecord) => void;
  readonly terminalizeAsFailure: (failure: FailureRecord) => Promise<RunExecutionOutcome>;
  readonly boundInputIdentity: (value: unknown) => string;
  readonly labelOf: (node: TaskRuntimeNode) => string;
}

export interface RunExecutionState {
  readonly accounting: ReturnType<typeof delegationAccountingExecution> | undefined;
  readonly assertAccounting: () => void;
  readonly canonicalInput: JsonValue | undefined;
  readonly taskIndex: ReadonlyMap<string, AnyTask>;
  readonly outputs: Record<string, JsonValue>;
  readonly checkpointRecords: Map<string, RunCheckpointRecord>;
  readonly childResultEvidence: Map<string, Extract<TerminalDependencyEvidence, { state: "delegation-resolved" }>>;
  readonly gateResultEvidence: Map<string, Extract<TerminalDependencyEvidence, { state: "gate-resolved" }>>;
  readonly skippedReasons: Map<string, Exclude<TerminalNotRunReason, "operator-asserted">>;
  readonly assertedRecords: Map<string, Readonly<{ step: string; assertedAt: IsoInstant; output: Readonly<{ schemaHash: Fingerprint; value: JsonValue }> }>>;
  readonly dryRunSteps: Map<string, RunPreviewStep>;
  readonly previewOnly: Set<string>;
  readonly scopeFor: (dependsOn: readonly NodeId[]) => RuntimeScope;
}
