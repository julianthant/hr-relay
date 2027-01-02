import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { assertCanonicalRunCommandScope } from "../../storage/sqlite/command-record-row.js";
import { authenticateRootRun } from "../../storage/sqlite/delegation-root-authority.js";
import { authenticateDelegationGroup, currentDelegationManifests } from "../../storage/sqlite/delegation-authority.js";
import { prepareDelegationRetry } from "../../storage/sqlite/delegation-retry-authority.js";
import { failedLaunchRetryAvailable } from "../lifecycle/failed-launch.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { CanonicalRecoverRunRequestSchema, CanonicalRetrySourceRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { retainedCheckpoint, validateRunContinuation, RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { captureRunContinuation, continuationEvidenceDigest } from "../../storage/sqlite/run-continuation.js";
import { RerunRefusedError, validateRerunSourcePlan } from "./rerun-source.js";
import { RunRecoveryPlanSchema } from "../../../models/run/recovery-plan.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunContinuation } from "../../../models/run/continuation.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";

import { validateCompletedTransactionContinuations } from "./transaction-continuation.js";
export { validateCompletedTransactionContinuations } from "./transaction-continuation.js";

export function authorizeLaunchRetry(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor,
  request: { sourceCommandId?: string; commandId: string }) {
  const source = request.sourceCommandId === undefined ? undefined : repositories.commands.get(request.sourceCommandId);
  if (source?.family !== "run" || source.type !== "retry" || source.requestedBy !== LOCAL_OPERATOR_ACTOR_ID
    || source.target.runId !== run.envelope.runId || source.target.expectedVersion !== run.version
    || request.commandId !== lifecycleCommandId("operator-retry", source.commandId)) return false;
  assertCanonicalRunCommandScope(repositories, source);
  return failedLaunchRetryAvailable(repositories, run, descriptor);
}

export function assertRunRecoveryCommandScope(repositories: AuthorityRepositories, sourceCommandId: string | undefined) {
  if (sourceCommandId === undefined) throw new RunContinuationRefusedError("run-recovery-command-scope-unavailable");
  const source = repositories.commands.get(sourceCommandId);
  if (source?.family !== "run" || source.type !== "recover-run") throw new RunContinuationRefusedError("run-recovery-command-scope-unavailable");
  try { assertCanonicalRunCommandScope(repositories, source); }
  catch (cause) { throw new RunContinuationRefusedError("run-recovery-command-scope-unavailable", { cause }); }
  return source;
}

export function planRunRecovery(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor, run: RunRecord,
  { sourceCommandId, schemaReader }: { sourceCommandId?: string; schemaReader?: EvidenceSchemaReader } = {}) {
  assertRunRecoveryCommandScope(repositories, sourceCommandId);
  return planCheckpointContinuation(repositories, descriptor, run, { intent: "recover", schemaReader });
}

export function isInterruptedRerunSource(repositories: Pick<AuthorityRepositories, "failures" | "writeIntents">, run: RunRecord): boolean {
  const state = run.lifecycle;
  return state.state === "terminal" && state.launchFailure === undefined && (state.outcome === "interrupted" || state.outcome === "failed"
    && state.failureId !== undefined && repositories.failures.get(state.failureId)?.code === "RUN_INTERRUPTED_BY_CRASH")
    && !repositories.writeIntents.listByRun(run.envelope.runId).some(intent => intent.status === "parked");
}

export function planInterruptedRerun(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor, run: RunRecord, schemaReader?: EvidenceSchemaReader) {
  if (run.envelope.parent !== undefined) throw new RerunRefusedError("invalid-state", "Rerun a delegated member from its parent.");
  const { continuation } = planCheckpointContinuation(repositories, descriptor, run, { intent: "recover", schemaReader });
  const visited = new Set<string>();
  const assertChildrenSettled = (owner: RunRecord): void => {
    if (visited.has(owner.envelope.runId)) return;
    visited.add(owner.envelope.runId);
    if (owner.lifecycle.state === "parked-write" || repositories.writeIntents.listByRun(owner.envelope.runId)
      .some(intent => intent.status === "attempting" || intent.status === "parked")) {
      throw new RerunRefusedError("invalid-state", "An uncertain write is still parked.");
    }
    for (const child of repositories.runs.listChildren(owner.envelope.runId)) assertChildrenSettled(child);
  };
  for (const source of [run, ...validateRunContinuation(repositories, run.envelope)]) assertChildrenSettled(source);
  return { continuation, retainedSteps: interruptedRetainedSteps(repositories, descriptor, run, continuation) };
}

export function interruptedRetainedSteps(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor,
  run: RunRecord, continuation: RunContinuation = captureRunContinuation(repositories, run)) {
  const delegated = new Map<string, boolean>();
  for (const source of [run, ...validateRunContinuation(repositories, run.envelope)]) {
    for (const manifest of currentDelegationManifests(repositories, source.envelope.runId)) {
      const { invocation, children } = authenticateDelegationGroup(repositories, manifest);
      if (!delegated.has(invocation.nodeId)) delegated.set(invocation.nodeId,
        children.every(({ child }) => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done"));
    }
  }
  const complete = new Set([...continuation.checkpoints, ...continuation.gates].map(row => String(row.nodeId)));
  const asserted = new Set(continuation.checkpoints.filter(reference => retainedCheckpoint(repositories, run.envelope, reference).assertion !== undefined)
    .map(row => String(row.nodeId)));
  return descriptor.timeline.flatMap(step => step.nodes.every(({ id }) => complete.has(id) || delegated.get(id) === true)
    ? [{ key: step.key, repeatable: !step.nodes.some(({ id }) => delegated.has(id) || asserted.has(id)) }] : []);
}

export function planDelegatedRetry(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor, run: RunRecord,
  { sourceCommandId, continuationOwner, schemaReader }: {
    sourceCommandId: string | undefined;
    continuationOwner?: NonNullable<Parameters<typeof prepareDelegationRetry>[2]["continuationOwner"]>;
    schemaReader?: EvidenceSchemaReader;
  }) {
  if (sourceCommandId === undefined) throw new RunContinuationRefusedError("delegation-retry-source-unavailable");
  if (continuationOwner !== undefined) {
    prepareDelegationRetry(repositories, run, { sourceCommandId, continuationOwner,
      commandId: lifecycleCommandId("continuation-child-retry", { ownerRunId: continuationOwner.runId, previousRunId: run.envelope.runId }) });
    return planCheckpointContinuation(repositories, descriptor, run, { intent: "recover", schemaReader });
  }
  const source = repositories.commands.get(sourceCommandId);
  if (run.envelope.parent === undefined || source?.family !== "run" || source.type !== "retry"
    || source.target.runId !== run.envelope.runId || source.target.expectedVersion !== run.version) throw new RunContinuationRefusedError("delegation-retry-source-unavailable");
  assertCanonicalRunCommandScope(repositories, source);
  return planCheckpointContinuation(repositories, descriptor, run, { intent: "delegated-retry", schemaReader });
}

function requireRecoverySource(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor, run: RunRecord, intent: "recover" | "delegated-retry") {
  const current = repositories.runs.get(run.envelope.runId);
  if (current === undefined || repositories.deletedRuns.get(run.envelope.runId) !== undefined
    || canonicalJsonStringify(current) !== canonicalJsonStringify(run))
    throw new RerunRefusedError("source-stale", "Checkpoint recovery source authority changed.");
  if (run.lifecycle.state !== "terminal" || run.lifecycle.launchFailure !== undefined || !["failed", "interrupted", ...(intent === "delegated-retry" ? ["cancelled"] : [])].includes(run.lifecycle.outcome))
    throw new RerunRefusedError("invalid-state", "Checkpoint recovery requires a failed or interrupted source.");
  if (run.envelope.workflow !== descriptor.id || run.envelope.descriptorVersion !== descriptor.version
    || run.envelope.contractFingerprint !== descriptor.contractFingerprint)
    throw new RerunRefusedError("schema-mismatch", "Checkpoint recovery requires the original workflow contract.");
}

function validateRecoveryInput(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor, run: RunRecord, schemaReader?: EvidenceSchemaReader) {
  if ((schemaReader?.({ kind: "run-input", id: run.envelope.runId }, run.input, run.input.parsed.schemaHash, deriveSchemaHash(descriptor.canonicalInput, "output")) ?? run.input.parsed.schemaHash) !== deriveSchemaHash(descriptor.canonicalInput, "output")
    || !descriptor.canonicalInput.safeParse(run.input.parsed.value).success)
    throw new RerunRefusedError("schema-mismatch", "Checkpoint recovery source input is incompatible.");
  const origin = run.sessionId === undefined || run.envelope.parent !== undefined ? undefined
    : repositories.lifecycleJournal.findRunOrigin(run.envelope.runId);
  const native = origin?.operation === "recover" ? CanonicalRecoverRunRequestSchema.parse(origin.request)
    : origin?.operation === "retry" ? CanonicalRetrySourceRequestSchema.parse(origin.request) : undefined;
  if (native?.sourceCommandId !== undefined) {
    try { authenticateRootRun(repositories, run); }
    catch (cause) { throw new RunContinuationRefusedError("run-recovery-source-origin-unavailable", { cause }); }
  } else validateRerunSourcePlan(repositories, run);
}

function planCheckpointContinuation(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor, run: RunRecord,
  { intent, schemaReader }: { intent: "recover" | "delegated-retry"; schemaReader?: EvidenceSchemaReader }) {
  requireRecoverySource(repositories, descriptor, run, intent);
  validateRecoveryInput(repositories, descriptor, run, schemaReader);
  const members = repositories.runs.listByItem({ workflow: descriptor.id, itemId: run.envelope.itemId });
  if (repositories.writeIntents.listAttemptingByItem({ workflowId: descriptor.id, itemId: run.envelope.itemId }).length > 0
    || members.some(member => repositories.writeIntents.listByRun(member.envelope.runId)
      .some(intent => intent.status === "attempting" || intent.status === "parked")))
    throw new RerunRefusedError("invalid-state", "Checkpoint recovery cannot reuse uncertain write authority.");
  const active = repositories.runtimeConfig.get();
  if (active === undefined || active.configFingerprint !== run.envelope.configFingerprint)
    throw new RerunRefusedError("schema-mismatch", "Checkpoint recovery requires the original runtime fingerprint.");
  validateCompletedTransactionContinuations(repositories, descriptor, run, { input: run.input.parsed.value, schemaReader });
  return RunRecoveryPlanSchema.parse({ kind: "checkpoint-recovery",
    source: { runId: run.envelope.runId, expectedVersion: run.version, attempt: run.envelope.attempt,
      inputDigest: continuationEvidenceDigest(run.input) },
    descriptorVersion: descriptor.version, descriptorFingerprint: descriptor.contractFingerprint,
    configSnapshotId: run.envelope.configSnapshotId, configFingerprint: run.envelope.configFingerprint,
    continuation: captureRunContinuation(repositories, run) });
}
