import { RunRecordSchema } from "../../../src/models/run/record.js";
import { deriveRunResultDigest, deriveTerminalDependencyDigest, RunResultRecordSchema } from "../../../src/models/run/result.js";
import { UcpathWorkStudyTransactionProofSchema, ucpathWorkStudyIdempotencyKey, workStudyProofExample } from "../../../src/models/systems/ucpath/match-paypath-work-study.js";
import { UcpathSubmitPayPathWorkStudy } from "../../../src/models/systems/ucpath/submit-paypath-work-study.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { WorkStudyCanonicalInput } from "../../../src/models/workflows/work-study/input.js";
import { WorkStudyReadTransactionPlan } from "../../../src/models/workflows/work-study/read-transaction-plan.js";
import { workStudyTarget } from "../../../src/rules/work-study/plan.js";
import { WriteIntentRecordSchema, deriveIdempotencyKeyDigest } from "../../../src/rules/write-safety/write-safety.js";
import { workStudyWorkflow } from "../../../src/workflows/work-study/workflow.js";
import { WRITE_INTENT_ATTEMPTING } from "./phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "./phase1f-run-fixtures.js";

export function payPathFilingFixture(state: "saved" | "already-filed" = "saved") {
  const plan = WorkStudyReadTransactionPlan.example;
  const { createdAt } = QUEUED_RUN;
  const envelope = { ...QUEUED_RUN.envelope, workflow: workStudyWorkflow.id, descriptorVersion: workStudyWorkflow.version };
  const result = { schemaHash: deriveSchemaHash(workStudyWorkflow.result.schema, "output"),
    value: { state, plan, receipt: workStudyProofExample } };
  const retained = RunResultRecordSchema.parse({
    ...envelopeResultIdentity(envelope), resultSchemaHash: result.schemaHash, result, resultDigest: deriveRunResultDigest(result),
    dependencyDigest: deriveTerminalDependencyDigest([]), dependencies: [], createdAt,
  });
  const run = RunRecordSchema.parse({ ...QUEUED_RUN, envelope, version: 2, claimGeneration: 1,
    input: { ...QUEUED_RUN.input, parsed: { protectedBindings: [], schemaHash: deriveSchemaHash(WorkStudyCanonicalInput, "output"),
      value: { emplId: plan.emplId, effectiveDate: "2026-08-03" } } },
    lifecycle: { state: "terminal", outcome: "done", endedAt: createdAt },
    completion: { kind: "done", resultDigest: retained.resultDigest, schemaVersion: 1,
      claim: { workerId: "fixture-worker", claimGeneration: 1 }, expectedVersion: 1, authorizedAt: createdAt },
  });
  const key = ucpathWorkStudyIdempotencyKey(workStudyTarget(plan));
  const intent = WriteIntentRecordSchema.parse({
    ...WRITE_INTENT_ATTEMPTING, status: "committed", workflowId: envelope.workflow, itemId: envelope.itemId,
    taskId: UcpathSubmitPayPathWorkStudy.id, runId: envelope.runId, runAttempt: envelope.attempt,
    idempotencyKey: key, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", key),
    completionProof: { schemaHash: deriveSchemaHash(UcpathWorkStudyTransactionProofSchema, "output"), value: workStudyProofExample },
    confirmedAt: createdAt,
  });
  return { run, retained, intent, key, target: { emplId: plan.emplId, positionNumber: plan.current.positionNumber } };
}

export function cancelledPayPathRun(run: ReturnType<typeof payPathFilingFixture>["run"]) {
  const { completion, ...rest } = run;
  if (completion === undefined) throw new Error("done PayPath fixture requires completion");
  return RunRecordSchema.parse({
    ...rest, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: run.updatedAt },
  });
}

function envelopeResultIdentity(envelope: typeof QUEUED_RUN.envelope) {
  const { runId, workflow, attempt, descriptorVersion, contractFingerprint, configFingerprint, configSnapshotId } = envelope;
  return { runId, workflowId: workflow, attempt, descriptorVersion, contractFingerprint, configFingerprint, configSnapshotId };
}
