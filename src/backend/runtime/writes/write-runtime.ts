import { z } from "zod";
import type { AnyTask } from "../../../workflow-kit/task.js";
import { ActorIdSchema, BrowserSystemIdSchema } from "../../../rules/identity/ids.js";
import type { WriteSequencerContext } from "../execution/run-execution-write.js";
import { taskIndexOf } from "./bounded-task.js";
import type { TransactionSessionHost, WriteSequencerDependencies } from "./write-sequencer/write-sequencer-ports.js";
import { requireCurrentPermanentKey } from "./write-sequencer/transaction-admission.js";
import { recoverOwnIntent } from "./write-sequencer/inline-write-recovery.js";
import { createSettledWriteReuse } from "./write-sequencer/settled-write-reuse.js";
import { buildCancelledProof, createWriteSettlement } from "./write-sequencer/write-settlement.js";
import { createTransactionProbe, proofFromPresentProbe } from "./write-sequencer/transaction-probe.js";
import { createTransactionTaskSteps } from "./write-sequencer/transaction-task-steps.js";

export function cancelledProofServices() {
  return Object.freeze({ parse: proofFromPresentProbe, build: buildCancelledProof });
}

export function systemOf(taskId: string) {
  return BrowserSystemIdSchema.parse(taskId.slice(0, taskId.lastIndexOf("/")));
}

export function createSequencerRuntime(deps: WriteSequencerDependencies, withPreviewDriver: TransactionSessionHost["withDriver"]) {
  const operator = ActorIdSchema.parse(deps.operator);
  z.number().int().positive().parse(deps.taskDeadlineMs);
  const taskIndex = taskIndexOf(deps.stores);
  const steps = createTransactionTaskSteps(deps);
  const probe = createTransactionProbe(deps, {
    steps, resolveInstance: (context, taskId) => resolvedInstanceFor(context, systemOf(taskId)),
  });
  const settlement = createWriteSettlement(deps, operator, steps.reportDiagnosticFailure);
  const settledWriteReuse = createSettledWriteReuse(deps, { probe, settlement });
  const admissionPorts = {
    systemOf, probe, settlement, settledWriteReuse,
    recoverOwnIntent: (input: Parameters<typeof recoverOwnIntent>[2]) => recoverOwnIntent(deps, { probe, settlement }, input),
  };
  const previewPorts = {
    probe, steps, systemOf, requireTask, resolveInstance: resolvedInstanceFor, withPreviewDriver,
    requireCurrentPermanentKey: (input: Parameters<typeof requireCurrentPermanentKey>[1]) => requireCurrentPermanentKey(deps, input),
  };

  function requireTask(taskId: string, role: string): AnyTask {
    const task = taskIndex.get(taskId);
    if (task === undefined) throw new Error(`no store implements ${role} task ${taskId}`);
    return task;
  }

  function resolvedInstanceFor(context: WriteSequencerContext, system: string): string {
    const instance = context.run.envelope.resolvedInstance[BrowserSystemIdSchema.parse(system)];
    if (instance === undefined) {
      throw new Error(
        `run ${context.run.envelope.runId} resolved no ${system} instance at enqueue, `
        + "and this transaction needs one",
      );
    }
    return instance;
  }
  return { deps, steps, settlement, settledWriteReuse, admissionPorts, previewPorts, requireTask, resolvedInstanceFor };
}

export type SequencerRuntime = ReturnType<typeof createSequencerRuntime>;
