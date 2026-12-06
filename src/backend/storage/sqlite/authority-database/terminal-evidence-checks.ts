import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import type { RunResultRecord } from "../../../../models/run/result.js";
import type { TerminalAuthorizationRecord } from "../../../../models/run/terminal-authorization.js";
import { WorkerControlRefusal } from "../../../../models/run/worker-control.js";
import type { RunClaimTokenSchema } from "../../../../models/run/worker.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import { CountRowSchema } from "../authority-connection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { invariantQueries } from "../authority-stored-rows.js";
import type { delegationEdgeForChild } from "../delegation-authority.js";

type Claim = z.infer<typeof RunClaimTokenSchema>;
export type ExecutionProofConnection = Readonly<{
  holdDelegationSnapshot(): () => void;
  assertProfileRuntime(): void;
  readRun(runId: string): RunRecord | undefined;
  readSlot: AuthorityRepositories["workerSlots"]["get"];
  authenticateHome(run: RunRecord, workflow: string): boolean;
  edgeForChild(parentId: string, childId: string): ReturnType<typeof delegationEdgeForChild>;
  readParent: AuthorityRepositories["runs"]["get"];
}>;

export function assertCurrentExecution(connection: ExecutionProofConnection, runId: string, claim: Claim): void {
  const releaseDelegationReads = connection.holdDelegationSnapshot();
  try {
    connection.assertProfileRuntime();
    const run = connection.readRun(runId), held = run === undefined ? undefined : runClaim(run);
    const slot = connection.readSlot(claim.workerId);
    if (run === undefined || held?.workerId !== claim.workerId || held.claimGeneration !== claim.claimGeneration
      || slot === undefined || slot.retiredAt !== null
      || !connection.authenticateHome(run, slot.workflow)) throw new WorkerControlRefusal("worker-execution-lost");

    const visited = new Set<string>();
    let current = run;
    for (;;) {
      if (visited.has(current.envelope.runId)) throw new Error("delegation-ancestry-cycle");
      visited.add(current.envelope.runId);
      if (current.envelope.parent === undefined) break;
      const edge = connection.edgeForChild(current.envelope.parent.runId, current.envelope.runId);
      if (edge.policy.cascadeCancel === "independent") break;
      const parent = connection.readParent(current.envelope.parent.runId);
      if (parent === undefined) throw new Error("delegation-parent-unavailable");
      current = parent;
    }
  } finally { releaseDelegationReads(); }
}

export function assertTerminalClaim(
  connection: ExecutionProofConnection,
  current: RunRecord,
  expectedVersion: number,
  claim: z.infer<typeof RunClaimTokenSchema>,
): void {
  if (current.version !== expectedVersion) {
    throw new Error(
      `run ${current.envelope.runId} is at version ${String(current.version)}, not ${String(expectedVersion)}`,
    );
  }
  const held = runClaim(current);
  if (held === undefined
    || held.workerId !== claim.workerId
    || held.claimGeneration !== claim.claimGeneration) {
    throw new Error(
      `run ${current.envelope.runId} is no longer claimed by ${claim.workerId} `
      + `at generation ${String(claim.claimGeneration)}`,
    );
  }
  assertCurrentExecution(connection, current.envelope.runId, claim);
}

export function assertFailureMatchesRun(
  failure: FailureRecord,
  current: RunRecord,
  descriptor: AnyWorkflowDescriptor,
): void {
  const envelope = current.envelope;
  if (failure.runId !== envelope.runId
    || failure.traceId !== envelope.traceId
    || failure.attempt !== envelope.attempt
    || failure.workflowId !== envelope.workflow) {
    throw new Error(`failure ${failure.failureId} identity does not match current run ${envelope.runId}`);
  }
  if (descriptor.id !== envelope.workflow
    || descriptor.version !== envelope.descriptorVersion
    || descriptor.contractFingerprint !== envelope.contractFingerprint) {
    throw new Error(`failure ${failure.failureId} descriptor does not match current run ${envelope.runId}`);
  }
  assertFailureNode(failure, descriptor);
}

function assertFailureNode(failure: FailureRecord, descriptor: AnyWorkflowDescriptor): void {
  if (failure.nodeId === undefined) {
    if (failure.taskId !== undefined) {
      throw new Error(`failure ${failure.failureId} carries task ${failure.taskId} without a node`);
    }
    return;
  }
  const node = descriptorRuntimeNodes(descriptor).find(({ id }) => id === failure.nodeId);
  if (node === undefined) {
    throw new Error(`failure ${failure.failureId} names node ${failure.nodeId} absent from descriptor`);
  }
  const allowedTaskIds = node.kind === "task"
    ? [node.uses.id]
    : node.kind === "transaction" ? [node.prepare.uses.id, node.commit.uses.id] : [];
  if (allowedTaskIds.length === 0 && failure.taskId !== undefined) {
    throw new Error(`failure ${failure.failureId} node ${failure.nodeId} owns no task ${failure.taskId}`);
  }
  if (allowedTaskIds.length > 0
    && (failure.taskId === undefined || !allowedTaskIds.includes(failure.taskId))) {
    throw new Error(
      `failure ${failure.failureId} task ${failure.taskId ?? "absent"} does not match `
      + `descriptor node ${failure.nodeId} (${allowedTaskIds.join(" or ")})`,
    );
  }
}

export function assertFailureWasCurrentExecution(failure: FailureRecord, current: RunRecord): void {
  if (failure.nodeId === undefined) return;
  if (current.lifecycle.state !== "running"
    || current.lifecycle.currentNodeId !== failure.nodeId) {
    throw new Error(
      `failure ${failure.failureId} names node ${failure.nodeId}, `
      + `but run ${failure.runId} is not executing that node`,
    );
  }
}

export function assertTerminalAuthorizationMatchesRun(
  authorization: TerminalAuthorizationRecord,
  current: RunRecord,
): void {
  const envelope = current.envelope;
  if (authorization.runId !== envelope.runId
    || authorization.workflowId !== envelope.workflow
    || authorization.attempt !== envelope.attempt
    || authorization.descriptorVersion !== envelope.descriptorVersion
    || authorization.contractFingerprint !== envelope.contractFingerprint) {
    throw new Error(
      `terminal authorization for ${authorization.runId} does not match current run ${envelope.runId}`,
    );
  }
}

export function assertTerminalAuthorizationConsequence(
  connection: Readonly<{ prepare: DatabaseSync["prepare"] }>,
  authorization: TerminalAuthorizationRecord,
  run: RunRecord,
): void {
  const exactCommonConsequence = Number(run.version) >= Number(authorization.expectedVersion) + 1
    && Number(run.claimGeneration) === Number(authorization.claim.claimGeneration)
    && run.lifecycle.state === "terminal"
    && run.lifecycle.outcome === authorization.kind
    && run.lifecycle.endedAt === authorization.authorizedAt
    && (run.version > authorization.expectedVersion + 1 || run.updatedAt === authorization.authorizedAt);
  const exactArmConsequence = authorization.kind === "done"
    || (run.lifecycle.state === "terminal"
      && run.lifecycle.outcome === "failed"
      && run.lifecycle.failureId === authorization.failureId);
  if (run.version > authorization.expectedVersion + 1) {
    const query = invariantQueries().find(({ name }) => name === "run-completion-revisions");
    if (query === undefined) throw new Error("missing completion revision invariant");
    if (CountRowSchema.parse(connection.prepare(query.sql).get()).count !== 0) {
      throw new Error("run completion has an unaccounted later revision");
    }
  }
  if (!exactCommonConsequence || !exactArmConsequence) {
    throw new Error(
      `run ${authorization.runId} does not match its exact ${authorization.kind} terminal authorization consequence`,
    );
  }
}

export function assertResultMatchesRun(
  connection: Readonly<{ validateContinuation(envelope: RunRecord["envelope"]): void }>,
  result: RunResultRecord,
  current: RunRecord,
): void {
  const envelope = current.envelope;
  if (canonicalJsonStringify(result.continuation ?? null) !== canonicalJsonStringify(envelope.continuation ?? null)) throw new Error("terminal-continuation-binding-mismatch");
  connection.validateContinuation(envelope);
  if (result.runId !== envelope.runId
    || result.workflowId !== envelope.workflow
    || result.attempt !== envelope.attempt
    || result.descriptorVersion !== envelope.descriptorVersion
    || result.contractFingerprint !== envelope.contractFingerprint
    || result.configFingerprint !== envelope.configFingerprint
    || result.configSnapshotId !== envelope.configSnapshotId) {
    throw new Error(`run result ${result.runId} identity or fingerprint does not match current run ${envelope.runId}`);
  }
}
