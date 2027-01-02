import type { RunRecord } from "../../../models/run/record.js";
import type { RerunPlanRefusalCode, RerunSource } from "../../../models/run/rerun.js";
import { onboardingI9LookupClassification, OnboardingReadI9Lookup } from "../../../models/workflows/onboarding/read-i9-lookup.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { validateNativeLifecycleRequest } from "../../storage/sqlite/native-lifecycle-request.js";
import { CanonicalCreateRunRequestSchema, CanonicalRetrySourceRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { assertTrustEvidenceIdentity } from "../trust/run-reader.js";

export class RerunRefusedError extends Error {
  constructor(readonly code: RerunPlanRefusalCode, message: string) {
    super(message); this.name = "RerunRefusedError";
  }
}

function isUnwrittenOnboardingLookupFailure(repositories: AuthorityRepositories, run: RunRecord): boolean {
  const { envelope: { parent, workflow, runId }, lifecycle } = run;
  if (!onboardingI9LookupClassification.matchesParentWorkflow(workflow)
    || parent !== undefined || lifecycle.state !== "terminal" || lifecycle.outcome !== "failed"
    || lifecycle.failureId === undefined) return false;
  const failure = repositories.failures.get(lifecycle.failureId);
  if (failure === undefined || !onboardingI9LookupClassification.matchesFailure(failure)
    || failure.taskId !== OnboardingReadI9Lookup.id || failure.writeState !== "not-attempted") return false;
  assertTrustEvidenceIdentity(run, failure, "Onboarding I-9 lookup failure");
  if (failure.failureId !== lifecycle.failureId) throw new Error("TRUST_EVIDENCE_IDENTITY_MISMATCH: Onboarding I-9 lookup failure ID");
  return repositories.writeIntents.listByRun(runId).length === 0;
}

type SuccessorBinding = Pick<RunRecord["envelope"], "parent" | "retryOf" | "sourceBound">;

function namesSource(binding: SuccessorBinding, sourceId: string): boolean {
  return binding.parent === undefined && (binding.retryOf === sourceId || binding.sourceBound?.source.runId === sourceId);
}

function deletedSuccessor(repositories: AuthorityRepositories, run: RunRecord): boolean {
  const { runId, workflow, itemId } = run.envelope;
  return repositories.deletedRuns.list().some(deleted => {
    if (deleted.workflow !== workflow) return false;
    const origin = repositories.lifecycleJournal.findRunOrigin(deleted.runId);
    if (origin === undefined) return false;
    validateNativeLifecycleRequest(origin);
    if (origin.operation === "create") {
      const request = CanonicalCreateRunRequestSchema.parse(origin.request);
      return request.workflow === workflow && namesSource(request, runId);
    }
    return deleted.itemId === itemId && (origin.operation === "retry" || origin.operation === "recover")
      && CanonicalRetrySourceRequestSchema.parse(origin.request).runId === runId;
  });
}

export function isSupersededOnboardingLookupFailure(repositories: AuthorityRepositories, run: RunRecord): boolean {
  if (!isUnwrittenOnboardingLookupFailure(repositories, run)) return false;
  const { workflow, runId } = run.envelope;
  return repositories.runs.listByWorkflow(workflow).some(({ envelope }) => namesSource(envelope, runId))
    || deletedSuccessor(repositories, run);
}

export function requireRerunSource(repositories: AuthorityRepositories, { runId }: RerunSource): RunRecord {
  if (repositories.deletedRuns.get(runId) !== undefined) throw new RerunRefusedError("target-deleted", "Rerun source was deleted");
  const run = repositories.runs.get(runId);
  if (run === undefined) throw new RerunRefusedError("target-not-found", "Rerun source does not exist");
  return run;
}

export function validateRerunSourcePlan(repositories: AuthorityRepositories, run: RunRecord) {
  if (run.sessionId === undefined) return;
  const session = repositories.runSessions.get(run.sessionId);
  if (session === undefined || session.workflow !== run.envelope.workflow) {
    throw new RerunRefusedError("schema-mismatch", "Rerun source session is missing or mismatched");
  }
  if (session.origin.kind !== "start-plan") return;
  const plan = repositories.startPlans.get(session.origin.startPlanId);
  if (plan === undefined || plan.workflowId !== run.envelope.workflow || plan.plannedBy !== session.origin.actorId
    || plan.descriptorVersion !== run.envelope.descriptorVersion || plan.descriptorFingerprint !== run.envelope.contractFingerprint
    || plan.configSnapshotId !== run.envelope.configSnapshotId || plan.configFingerprint !== run.envelope.configFingerprint
    || plan.consumedBy?.consumedAt !== session.startedAt
    || !plan.planned.some(entry => entry.itemId === run.envelope.itemId)) {
    throw new RerunRefusedError("schema-mismatch", "Rerun source start plan is missing or mismatched");
  }
  return plan;
}
