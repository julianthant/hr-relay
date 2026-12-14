import { z } from "zod";
import type { AnyCommitTaskContract } from "../../../models/task/task-contract.js";
import { UcpathTerminationTargetSchema } from "../../../models/ui/ucpath-smart-hr-termination.js";
import { IsoInstantSchema, type TaskId } from "../../../rules/identity/ids.js";
import { acceptsRecheckTransactionId } from "../../../rules/write-safety/parked-resolution.js";
import { probeVerdictSchema } from "../../../rules/write-safety/write-safety.js";
import type { TaskLogger } from "../../../workflow-kit/task.js";
import type { TaskStoreRegistry } from "../../../workflow-kit/task-registry.js";
import type { TransactionSessionHost } from "./write-sequencer/write-sequencer-ports.js";
import {
  beginBoundedTask,
  RunnableTaskSchema,
  taskCtx,
  taskIndexOf,
  type BoundedTaskDeps,
  type BoundedTaskRecordBatch,
} from "./bounded-task.js";

export interface ProbeReadDeps extends BoundedTaskDeps {
  readonly stores: TaskStoreRegistry;
  readonly sessions: Pick<TransactionSessionHost, "withDriver">;
  readonly retainCallback?: (settlement: Promise<unknown>) => void;
}

export type RuntimeProbeVerdict = z.output<ReturnType<typeof probeVerdictSchema>>;

function selectProbe(input: Parameters<typeof executeIdempotencyProbe>[1]) {
  const { commitContract } = input;
  const completion = commitContract.writeSafety.completion;
  if (input.transactionId !== undefined && !acceptsRecheckTransactionId(completion)) {
    throw new Error("write-recheck-transaction-id-unsupported");
  }
  const payPathRecheck = input.parkedRecheck === true && completion.kind !== "receipt"
    && completion.verify.taskId === "ucpath/verify-paypath-work-study";
  const useVerifier = completion.kind !== "receipt" && (input.transactionId !== undefined || payPathRecheck);
  const probeRef = useVerifier ? completion.verify : commitContract.writeSafety.idempotency.probe;
  return { probeRef, payPathRecheck };
}

function prepareProbe(deps: ProbeReadDeps, input: Parameters<typeof executeIdempotencyProbe>[1]) {
  const { commitContract } = input;
  const { probeRef, payPathRecheck } = selectProbe(input);
  const probeTask = taskIndexOf(deps.stores).get(probeRef.taskId);
  if (probeTask === undefined) throw new Error(`no store implements idempotency probe ${probeRef.taskId}`);
  if (probeTask.contract.effect !== "read") {
    throw new Error(`idempotency probe ${probeRef.taskId} is not a read task`);
  }
  const need = probeTask.impl.sessions[0];
  if (need === undefined) {
    throw new Error(`idempotency probe ${probeRef.taskId} declares no browser session need`);
  }
  let probeInput: unknown;
  try {
    probeInput = probeTask.contract.input.parse(input.transactionId === undefined ? input.commitInput
      : { ...UcpathTerminationTargetSchema.parse(input.commitInput), transactionId: input.transactionId });
  } catch (error) {
    throw new Error(
      `idempotency probe ${probeRef.taskId} cannot bind the commit input; a dedicated probe input `
      + "binding has not been declared for this contract",
      { cause: error },
    );
  }
  const proofSchema = commitContract.writeSafety.completion.proofSchema;
  return { probeTask, probeRef, need, probeInput, proofSchema, payPathRecheck };
}

export async function executeIdempotencyProbe(
  deps: ProbeReadDeps,
  input: Readonly<{
    commitContract: AnyCommitTaskContract;
    commitInput: unknown;
    transactionId?: string;
    parkedRecheck?: boolean;
    instance: string;
    signal: AbortSignal;
    screenshotOwner?: Readonly<{ nodeId: string; attempt: number; log: Pick<TaskLogger, "warn"> }>;
    onRecord?: (taskId: TaskId, batch: BoundedTaskRecordBatch) => void;
    onTaskSignal?: (signal: AbortSignal) => void;
  }>,
): Promise<z.output<ReturnType<typeof probeVerdictSchema>>> {
  const { probeTask, probeRef, need, probeInput, proofSchema, payPathRecheck } = prepareProbe(deps, input);
  const raw = await deps.sessions.withDriver(need, input.instance, input.signal, { operation: async (driver, captureScreenshot) => {
    const invocation = beginBoundedTask(deps, probeRef.taskId, input.signal, { run: (innerSignal, recordData) => {
      input.onTaskSignal?.(innerSignal);
      const run = RunnableTaskSchema.parse(probeTask.impl.run);
      return run({
        input: probeInput,
        ctx: { ...taskCtx(probeRef.taskId, innerSignal, recordData, deps.log), driver },
      });
    }, onRecord: input.onRecord === undefined ? undefined : (batch) => input.onRecord?.(probeRef.taskId, batch) });
    deps.retainCallback?.(invocation.settlement);
    const { raw: output } = await invocation.bounded;
    if (input.screenshotOwner !== undefined) await captureScreenshot();
    return output;
  }, screenshotOwner: input.screenshotOwner === undefined ? undefined : { ...input.screenshotOwner, taskId: probeRef.taskId } });
  try {
    const verdict = probeVerdictSchema(proofSchema).parse(probeTask.contract.output.parse(raw));
    if (payPathRecheck && verdict.state === "present") {
      return { state: "unknown", reason: "SS Smart HR does not identify the reviewed position and fenced PayPath Save",
        observedAt: IsoInstantSchema.parse(deps.clock.now().toISOString()) };
    }
    if (input.transactionId !== undefined && verdict.state === "present") {
      const target = UcpathTerminationTargetSchema.parse(input.commitInput);
      const observed = z.object({ emplId: z.string(), effectiveDate: z.string(), transactionId: z.string() }).parse(verdict.proof);
      if (observed.transactionId !== input.transactionId || observed.emplId !== target.emplId
        || observed.effectiveDate !== target.effectiveDate) throw new Error("write-recheck-transaction-identity-mismatch");
    }
    return verdict;
  } catch (error) {
    throw new Error(
      `idempotency probe ${probeRef.taskId} output does not parse as a ProbeVerdict; a probe that `
      + "cannot state present/absent/ambiguous/unknown has no fail-closed reading",
      { cause: error },
    );
  }
}
