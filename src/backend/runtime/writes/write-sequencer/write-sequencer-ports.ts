import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { descriptorRuntimeNodes } from "../../../../workflow-kit/workflow.js";
import type { SessionNeed } from "../../../../models/sessions/session.js";
import type { EvidenceSchemaReader } from "../../../../models/storage/evidence-schema-admission.js";
import type { IdFactory } from "../../../../rules/identity/identifiers.js";
import type { TaskId } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import type { BrowserDriver, TaskLogger } from "../../../../workflow-kit/task.js";
import type { TaskStoreRegistry } from "../../../../workflow-kit/task-registry.js";
import type { SpanEmitter } from "../../../logs/span-emitter.js";
import type { WorkerRunLifecyclePort } from "../../../runs/lifecycle/run-record-service.js";
import type { AuthorityRepositories } from "../../../storage/sqlite/authority-repositories.js";
import { checkEarlierSaves, type EarlierSaveRepositories } from "../../../storage/sqlite/earlier-save.js";
import { RunContinuationRefusedError } from "../../../storage/sqlite/run-continuation.js";
import type { AtomicWriteCommitReport, SequencedWriteCommitStep } from "../../../storage/sqlite/write-commit-contracts.js";
import { readEarlierSave, type WriteSequencerContext } from "../../execution/run-execution-write.js";
import type { MonotonicDeadlineScheduler } from "../../scheduling/deadline-scheduler.js";

export type WriteSequencerRepositories = Omit<AuthorityRepositories, "runs"> & {
  readonly runs: Pick<AuthorityRepositories["runs"], "get" | "listByItem" | "listStartedFrom" | "listChildren">;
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

export interface TransactionSessionHost {
  withDriver<Result>(
    need: SessionNeed,
    instance: string | undefined,
    signal: AbortSignal,
    options: { operation: (driver: BrowserDriver, captureScreenshot: () => Promise<void>) => Promise<Result>,
    screenshotOwner?: Readonly<{ taskId: TaskId; nodeId: string; attempt: number; log: Pick<TaskLogger, "warn">; sampleLabels?: readonly string[] }>,
  }): Promise<Result>;
  withTransactionDriver<Result>(
    need: SessionNeed,
    instance: string | undefined,
    signal: AbortSignal,
    options: { operation: TransactionDriverOperation<Result>,
    screenshotOwner?: Readonly<{ taskId: TaskId; nodeId: string; attempt: number; log: Pick<TaskLogger, "warn">; sampleLabels?: readonly string[] }>,
  }): Promise<Result>;
  closeAll(reason: "parked"): Promise<void>;
}

export interface WriteSequencerHooks {
  afterSequencedStep?(step: SequencedWriteCommitStep): void;
}

export interface WriteSequencerDependencies {
  readonly flushDiagnostics?: () => Promise<void>;
  readonly lifecycle: Pick<WorkerRunLifecyclePort, "workerTransition" | "stopBeforeWrite">;
  readonly stores: TaskStoreRegistry;
  readonly authority: WriteSequencerAuthority;
  readonly sessions: TransactionSessionHost;
  readonly emitter: SpanEmitter;
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly scheduler: MonotonicDeadlineScheduler;
  readonly taskDeadlineMs: number;
  readonly operator: unknown;
  readonly log: TaskLogger;
  readonly hooks?: WriteSequencerHooks;
}

export function requireEarlierSavesSettled(repositories: EarlierSaveRepositories, { run, node, descriptor }: WriteSequencerContext): void {
  const taskId = node.commit.uses.id;
  const checkRetries = node.onAbsence === "stay-parked" && node.commit.uses.writeSafety.idempotency.oneOpenWrite === undefined;
  const blocksRetry = (save: Extract<WriteIntentRecord, { status: "retryable" }>) =>
    save.workflowId === descriptor.id && (save.taskId === taskId || save.settlement.state === "operator-confirmed-absent")
    && descriptorRuntimeNodes(descriptor).some(step => step.kind === "transaction" && step.onAbsence === "stay-parked" && step.commit.uses.id === save.taskId);
  const check = readEarlierSave(taskId, () => checkEarlierSaves(repositories, run, checkRetries ? blocksRetry : undefined));
  if (check.state === "unresolved") {
    throw new TaskError(taskId, "EARLIER_SAVE_UNRESOLVED", "An earlier save is still unresolved.", { earlierWriteIntentId: check.save.writeIntentId });
  }
  if (check.state === "chain-unavailable") throw new RunContinuationRefusedError("run-continuation-source-unavailable");
  if (check.state === "source-deleted") throw new TaskError(taskId, "EARLIER_RUN_DELETED", ERROR_CATALOG.EARLIER_RUN_DELETED.text);
}

export type ProvedAbsence = Readonly<{
  intent: Extract<WriteIntentRecord, { status: "parked" }>;
  settlement: Readonly<Record<string, unknown>>;
  resolution: Readonly<Record<string, unknown>>;
}>;

export function settleProvedAbsence(deps: Pick<WriteSequencerDependencies, "authority">, context: WriteSequencerContext, absence: ProvedAbsence): void {
  const { intent, settlement, resolution } = absence;
  const run = deps.authority.authority.runs.get(context.run.envelope.runId);
  if (run === undefined) throw new Error("parked-write-absence-run-missing");
  const settled = deps.authority.writes.settleResolvedParkedAbsence({ writeIntentId: intent.writeIntentId, generation: intent.generation,
    expectedIntentVersion: intent.version, observedRunVersion: run.version, claim: context.claim, settlement, resolution });
  if (settled.status !== "retryable") throw new Error("parked-write-absence-settlement-required");
}
