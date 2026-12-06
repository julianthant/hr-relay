import type { SessionNeed } from "../../../../models/sessions/session.js";
import type { EvidenceSchemaReader } from "../../../../models/storage/evidence-schema-admission.js";
import type { IdFactory } from "../../../../rules/identity/identifiers.js";
import type { TaskId } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { BrowserDriver, TaskLogger } from "../../../../workflow-kit/task.js";
import type { TaskStoreRegistry } from "../../../../workflow-kit/task-registry.js";
import type { SpanEmitter } from "../../../logs/span-emitter.js";
import type { WorkerRunLifecyclePort } from "../../../runs/lifecycle/run-record-service.js";
import type { AuthorityRepositories } from "../../../storage/sqlite/authority-repositories.js";
import type { AtomicWriteCommitReport, SequencedWriteCommitStep } from "../../../storage/sqlite/write-commit-contracts.js";
import type { MonotonicDeadlineScheduler } from "../../scheduling/deadline-scheduler.js";

/** The authority surface the sequencer needs; `AuthorityDatabase` satisfies it. */
export type WriteSequencerRepositories = Omit<AuthorityRepositories, "runs"> & {
  readonly runs: Pick<AuthorityRepositories["runs"], "get">;
};

export interface WriteSequencerAuthority {
  readonly runLifecycle?: Readonly<{ evidenceSchemaHash: EvidenceSchemaReader }>;
  readonly authority: WriteSequencerRepositories;
  withAuthorityTransaction<Result>(work: (repositories: WriteSequencerRepositories) => Result): Result;
  readonly writes: Readonly<{
    commitWriteAttempt(input: unknown, checkpoint: unknown): AtomicWriteCommitReport;
    commitRecheckedParkedWrite(input: unknown): AtomicWriteCommitReport;
    settleResolvedParkedAbsence(input: unknown): WriteIntentRecord;
  }>;
}

export type TransactionDriverOperation<Result> = (
  driver: BrowserDriver,
  ownership: Readonly<{ readonly signal: AbortSignal; retainAfterFence(): void }>,
  captureScreenshot: (boundary?: "step" | "before-submit" | "after-submit") => Promise<void>,
) => Promise<Result>;

// Use the same session manager bound by the worker loop; recovery binds retained config separately.
export interface TransactionSessionHost {
  withDriver<Result>(...args: [
    need: SessionNeed,
    instance: string | undefined,
    signal: AbortSignal,
    operation: (driver: BrowserDriver, captureScreenshot: () => Promise<void>) => Promise<Result>,
    screenshotOwner?: Readonly<{ taskId: TaskId; nodeId: string; attempt: number; log: Pick<TaskLogger, "warn">; sampleLabels?: readonly string[] }>,
  ]): Promise<Result>;
  withTransactionDriver<Result>(...args: [
    need: SessionNeed,
    instance: string | undefined,
    signal: AbortSignal,
    operation: TransactionDriverOperation<Result>,
    screenshotOwner?: Readonly<{ taskId: TaskId; nodeId: string; attempt: number; log: Pick<TaskLogger, "warn">; sampleLabels?: readonly string[] }>,
  ]): Promise<Result>;
  closeAll(reason: "parked"): Promise<void>;
}

export interface WriteSequencerHooks {
  afterSequencedStep?(step: SequencedWriteCommitStep): void;
}

export interface WriteSequencerDependencies {
  readonly flushDiagnostics?: () => Promise<void>;
  readonly lifecycle: Pick<WorkerRunLifecyclePort, "workerTransition">;
  readonly stores: TaskStoreRegistry;
  readonly authority: WriteSequencerAuthority;
  readonly sessions: TransactionSessionHost;
  readonly emitter: SpanEmitter;
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly scheduler: MonotonicDeadlineScheduler;
  /** Immutable per-invocation task bound (ref execution-and-sessions ); no default, no opt-out. */
  readonly taskDeadlineMs: number;
  /** The acting operator identity from the config domain (ref clock-config-secrets); never fabricated. */
  readonly operator: unknown;
  readonly log: TaskLogger;
  readonly hooks?: WriteSequencerHooks;
}
