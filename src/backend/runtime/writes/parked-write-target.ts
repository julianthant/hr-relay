import type { RunRecord } from "../../../models/run/record.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import type { ParkedWriteCheckTarget } from "../../../rules/commands/commands.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { WriteResolutionContext } from "../../runs/commands/write-resolution-command.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { rebuildCommitInput, requireWriteResolutionBinding } from "./write-resolution-binding.js";

export function requireParkedWriteCheckTarget(repositories: Pick<AuthorityRepositories, "runs" | "writeIntents" | "writeAttempts" | "runCheckpoints" | "gateResults">,
  target: ParkedWriteCheckTarget, descriptor: AnyWorkflowDescriptor | undefined) {
  const run = repositories.runs.get(target.runId), intent = repositories.writeIntents.get(target.writeIntentId);
  const attempt = repositories.writeAttempts.get(target.writeAttemptId);
  if (run === undefined || intent?.status !== "parked" || attempt?.outcome.state !== "parked" || descriptor === undefined) throw new WorkerControlRefusal("parked-check-authority-changed");
  requireParkedRun(run, target);
  requireParkedIntent(intent, target);
  if (attempt.writeIntentId !== target.writeIntentId || attempt.generation !== target.intentGeneration || attempt.runId !== target.runId
    || attempt.runAttempt !== target.runAttempt || attempt.bindingProofDigest !== target.bindingProofDigest
    || intent.bindingProof.afterPrepareSpanPath !== `${target.traceId}/${target.nodeId}/prepare`) throw new WorkerControlRefusal("parked-check-authority-changed");
  const { node } = requireWriteResolutionBinding({ arm: "recovery-probe", descriptor, run, intent, repositories });
  if (node.id !== target.nodeId || descriptor.id !== target.workflowId) throw new WorkerControlRefusal("parked-check-node-changed");
  return { run, intent, node, commitInput: rebuildCommitInput(repositories, descriptor, node, { run, intent }) };
}

function requireParkedRun(run: RunRecord, target: ParkedWriteCheckTarget) {
  if (run.lifecycle.state !== "parked-write" || run.version !== target.runVersion || run.envelope.workflow !== target.workflowId
    || run.envelope.itemId !== target.itemId || run.envelope.attempt !== target.runAttempt || run.envelope.traceId !== target.traceId
    || run.lifecycle.writeIntentId !== target.writeIntentId || run.lifecycle.intentGeneration !== target.intentGeneration) throw new WorkerControlRefusal("parked-check-authority-changed");
}

function requireParkedIntent(intent: Extract<WriteResolutionContext["intent"], { status: "parked" }>, target: ParkedWriteCheckTarget) {
  if (intent.version !== target.intentVersion || intent.generation !== target.intentGeneration || intent.currentAttemptId !== target.writeAttemptId
    || intent.runId !== target.runId || intent.runAttempt !== target.runAttempt || intent.workflowId !== target.workflowId || intent.itemId !== target.itemId
    || intent.bindingProofDigest !== target.bindingProofDigest || intent.idempotencyKeyDigest !== target.occurrenceKeyDigest) throw new WorkerControlRefusal("parked-check-authority-changed");
}
