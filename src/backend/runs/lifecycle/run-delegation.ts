import type { VerifyOcrRerunPdf } from "../start/standalone-ocr-rerun.js";
import { ReadApprovedOcrRecord } from "../../../models/processing/ocr/read-approved-record.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RunExistence } from "../../../models/config/authority.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunClaimToken } from "../../../models/run/worker.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { workflowDelegationAccounting, descriptorRuntimeNodes, workflowPlanning, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { assertDelegationRetryUnwritten } from "../../storage/sqlite/delegation-retry-authority.js";
import { DelegationRetryRequestSchema } from "../../storage/sqlite/delegation-contracts.js";
import { continuationDelegationGroups } from "../../storage/sqlite/run-continuation-delegation.js";
import { RunContinuationRefusedError, validateRunContinuation, continuationEvidenceDigest } from "../../storage/sqlite/run-continuation.js";
import { selectRunRuntime } from "../settings/run-settings.js";
import { protectedSubjectDisplay } from "../start/protected-input.js";
import { requireLifecycleApplied } from "./run-lifecycle-outcome.js";
import { parentRefreshAuthorization, recover as recoverRun, requeue as requeueRun, retry as retryRun } from "./run-recovery.js";
import { terminalize as terminalizeRun } from "./run-terminalization.js";
import { RunAdmission } from "./run-admission.js";
import type { RelatedRunChange, RunMutationOutcome, RunRecordOperationPort, RunQueuedPublication, RunRecoveryOutcome } from "./run-record-service.js";

export abstract class RunDelegation extends RunAdmission {
  readonly #operationPort: RunRecordOperationPort;

  constructor(...args: ConstructorParameters<typeof RunAdmission>) {
    super(...args);
    this.#operationPort = args[0];
  }

  delegationRetryExecution(input: Readonly<{ runId: string; claim: RunClaimToken }>) {
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      this.assertCurrentExecution(input);
      const run = repositories.runs.get(input.runId);
      if (run === undefined) throw new RunContinuationRefusedError("run-continuation-authority-unavailable");
      if (run.envelope.parent === undefined || run.envelope.retryOf === undefined || run.envelope.continuation === undefined) return;
      validateRunContinuation(repositories, run.envelope);
      const parent = repositories.runs.get(run.envelope.parent.runId);
      if (parent === undefined) throw new RunContinuationRefusedError("run-continuation-delegation-owner-mismatch");
      const authorization = parentRefreshAuthorization(this.dependencies, repositories, run);
      const plan = authorization === undefined ? undefined : workflowDelegationAccounting(authorization, parent);
      if (plan === undefined) return;
      const node = approvedTask(plan);
      if (node === undefined) return;
      const dependencyId = retryDependency(repositories, parent, run, plan);
      if (!isOperatorRetry(repositories, dependencyId, run.envelope.retryOf)) return;
      const retained = retainedCheckpoint(repositories, run, run.envelope.continuation, node.id);
      if (retained === undefined) return;
      const previous = repositories.runs.get(run.envelope.retryOf);
      if (previous === undefined) throw new RunContinuationRefusedError("run-continuation-delegation-owner-mismatch");
      assertDelegationRetryUnwritten(repositories, previous, plan.target);
      return Object.freeze({ nodeId: node.id, assertRetained: (output: RunCheckpointRecord["output"]) => {
        this.assertCurrentExecution(input);
        if (canonicalJsonStringify(output) !== canonicalJsonStringify(retained.output))
          throw new RunContinuationRefusedError("delegation-accounting-upstream-checkpoint-changed");
      } });
    });
  }

  terminalize(input: unknown, descriptor: AnyWorkflowDescriptor | undefined, factoryAuthorization?: object): RunMutationOutcome {
    return terminalizeRun(this.dependencies, this.#operationPort, { input, descriptor, factoryAuthorization });
  }

  override requeue(input: unknown): RunRecoveryOutcome {
    return requeueRun(this.dependencies, this.#operationPort, input);
  }

  retry(input: unknown, descriptor: AnyWorkflowDescriptor, publication?: RunQueuedPublication, verifyPdf?: VerifyOcrRerunPdf): RunMutationOutcome | RunExistence {
    return retryRun(this.dependencies, this.#operationPort, { input, descriptor, publication }, verifyPdf);
  }

  recover(input: unknown, descriptor: AnyWorkflowDescriptor, publication?: RunQueuedPublication): RunMutationOutcome | RunExistence {
    return recoverRun(this.dependencies, this.#operationPort, { input, descriptor, publication });
  }

  continueDelegations(parent: RunRecord, sourceCommandId: string, relatedRunChanges: RelatedRunChange[] = []): readonly RunRecord[] {
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      const replacements: RunRecord[] = [];
      const groups = continuationDelegationGroups(repositories, parent.envelope);
      for (const { group } of groups) {
        for (const member of group.children) {
          const child = member.child;
          if (child.lifecycle.state !== "terminal" || !["failed", "interrupted"].includes(child.lifecycle.outcome)) continue;
          const descriptor = this.dependencies.resolveDescriptor?.(child.envelope.workflow);
          if (descriptor === undefined) throw new Error("delegation-continuation-descriptor-unavailable");
          const outcome = this.recover({
            commandId: lifecycleCommandId("continuation-child-retry", { ownerRunId: parent.envelope.runId, previousRunId: child.envelope.runId }),
            sourceCommandId, runId: child.envelope.runId, expectedVersion: child.version,
            continuationOwner: { runId: parent.envelope.runId, version: parent.version, attempt: parent.envelope.attempt },
            runtimeConfig: selectRunRuntime(repositories), appVersion: parent.appVersion,
          }, descriptor, { ...protectedSubjectDisplay(retainedRunProtectedBindings(child), () => ({
            title: workflowPlanning(descriptor).title(child.input.parsed.value),
            subtitle: workflowPlanning(descriptor).subtitle(child.input.parsed.value),
          })), actorId: "local-operator" });
          this.#appendReplacements({ outcome, replacements, relatedRunChanges, sourceCommandId });
        }
      }
      return replacements;
    });
  }

  #appendReplacements({ outcome, replacements, relatedRunChanges, sourceCommandId }: {
    outcome: ReturnType<RunDelegation["recover"]>; replacements: RunRecord[]; relatedRunChanges: RelatedRunChange[]; sourceCommandId: string;
  }) {
    if (outcome.state === "refused") throw new RunContinuationRefusedError(`run-continuation-child-${outcome.refusal.reason}`);
    const replacement = requireLifecycleApplied(outcome);
    if ((outcome.state === "applied" || outcome.state === "applied-already") && "run" in outcome) relatedRunChanges.push(...outcome.relatedRunChanges ?? []);
    replacements.push(replacement);
    replacements.push(...this.continueDelegations(replacement, sourceCommandId, relatedRunChanges));
  }
}

type Plan = NonNullable<ReturnType<typeof workflowDelegationAccounting>>;

function retryDependency(repositories: AuthorityRepositories, parent: RunRecord, run: RunRecord, plan: Plan) {
  const selected = repositories.dependencies.groups(parent.envelope.runId).flatMap(({ group }) =>
    group.children.filter(member => member.child.envelope.runId === run.envelope.runId).map(member => ({ group, member })));
  const bound = selected[0];
  if (selected.length !== 1 || bound === undefined || bound.member.attempt !== "retry"
    || bound.member.history.at(-2) !== run.envelope.retryOf || bound.group.invocation.nodeId !== plan.joinNodeId
    || plan.target.id !== run.envelope.workflow || plan.target.version !== run.envelope.descriptorVersion
    || plan.target.contractFingerprint !== run.envelope.contractFingerprint)
    throw new RunContinuationRefusedError("run-continuation-delegation-owner-mismatch");
  return bound.member.dependency.dependencyId;
}

function approvedTask(plan: Plan) {
  const approved = descriptorRuntimeNodes(plan.target).filter(node => node.kind === "task" && node.uses.id === ReadApprovedOcrRecord.id);
  if (approved.length === 0) return;
  const node = approved[0];
  if (approved.length !== 1 || node?.kind !== "task") throw new RunContinuationRefusedError("delegation-accounting-scope-unavailable");
  return node;
}

function isOperatorRetry(repositories: AuthorityRepositories, dependencyId: string, previousRunId: string) {
  const command = repositories.lifecycleJournal.getCommand(lifecycleCommandId("delegation-retry", {
    dependencyId, previousRunId }));
  if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "delegation-retry")
    throw new RunContinuationRefusedError("run-continuation-delegation-owner-mismatch");
  const retry = DelegationRetryRequestSchema.parse(command.request), source = repositories.commands.get(retry.sourceCommandId);
  return retry.continuationOwner === undefined && source?.family === "run" && source.type === "retry";
}

function retainedCheckpoint(repositories: AuthorityRepositories, run: RunRecord,
  continuation: NonNullable<RunRecord["envelope"]["continuation"]>, nodeId: string) {
  const reference = continuation.checkpoints.find(row => row.nodeId === nodeId);
  if (reference === undefined) return;
  const retained = repositories.runCheckpoints.get({ workflowId: run.envelope.workflow, itemId: run.envelope.itemId,
    nodeId, attempt: reference.attempt, claimGeneration: reference.claimGeneration });
  if (retained === undefined || retained.runId !== reference.runId || continuationEvidenceDigest(retained) !== reference.digest)
    throw new RunContinuationRefusedError("delegation-accounting-upstream-checkpoint-unavailable");
  if (repositories.runCheckpoints.listByAttempt(run.envelope.workflow, run.envelope.itemId, nodeId, run.envelope.attempt)
    .some(record => record.runId === run.envelope.runId)) return;
  return retained;
}
