import { testRunService } from "../../../fixtures/run-lifecycle-fixtures.js";
import { PERSON_LOOKUP_ACTIVE, personLookupTerminalIdentityEvidence } from "../../run-integration-world.js";
import { fenceWriteFixture } from "../../write-fence-fixture.js";
import { buildRunResult } from "../../../../../src/backend/runs/lifecycle/run-result.js";
import { type RunRecord } from "../../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../../../src/models/workflow/checkpoint.js";
import { ReadActiveStatus } from "../../../../../src/models/workflows/person-lookup/read-active-status.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { deriveIdempotencyKeyDigest, deriveWriteAuthorityReason, deriveWriteBindingProofDigest } from "../../../../../src/rules/write-safety/write-safety.js";
import { personLookupDescriptor } from "../../registered-workflows.js";
import { CONFIG_FINGERPRINT, CONTRACT_FINGERPRINT, FAILURE_FINGERPRINT, SEEDED_AT, SEEDED_NOW, WORKFLOW_ID } from "./seeded-identity.js";
import { claimOf, uuidOf, type SeedWorld } from "./seeded-queue.js";

function writeBinding(run: RunRecord) {
  return {
    kind: "subject-match",
    version: 1,
    proofId: uuidOf(907),
    runId: run.envelope.runId,
    attempt: run.envelope.attempt,
    leaseId: uuidOf(908),
    taskId: "ucpath/terminate-person",
    observationId: "ucpath.termination.subject",
    pageStateId: "ucpath.termination-ready",
    expected: {
      kind: "person",
      identifierKind: "eid",
      bindingDigest: "3".repeat(64),
      displaySuffix: "5121",
    },
    observed: {
      kind: "person",
      identifierKind: "eid",
      bindingDigest: "3".repeat(64),
      displaySuffix: "5121",
    },
    match: "match",
    observedAt: SEEDED_NOW,
    afterPrepareSpanPath: "terminate/prepare",
  };
}

export function fenceAndParkWrite(world: SeedWorld, run: RunRecord): void {
  const runId = run.envelope.runId;
  const idempotencyKey = "10555121|termination|2026-08-03";
  const bindingProof = writeBinding(run);
  const binding = {
    runId, runAttempt: run.envelope.attempt, bindingProof,
    bindingProofDigest: deriveWriteBindingProofDigest(bindingProof), fencedAt: SEEDED_NOW,
  };
  const fenced = fenceWriteFixture(world.database, {
    intent: {
      writeIntentId: uuidOf(906),
      workflowId: WORKFLOW_ID,
      itemId: run.envelope.itemId,
      taskId: "ucpath/terminate-person",
      system: "ucpath",
      idempotencyKey,
      idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", idempotencyKey),
      currentAttemptId: uuidOf(909),
      generation: 1,
      ...binding,
      status: "attempting",
      version: 1,
      createdAt: SEEDED_NOW,
      updatedAt: SEEDED_NOW,
    },
    attempt: {
      writeAttemptId: uuidOf(909),
      writeIntentId: uuidOf(906),
      generation: 1,
      ...binding,
      leaseId: uuidOf(908),
      outcome: { state: "attempting" },
      recordedAt: SEEDED_NOW,
    },
  });
  if (fenced.state !== "fenced") throw new Error(`the seeded write fence answered ${fenced.state}`);
  world.database.authority.writeIntents.parkAttempt({
    writeIntentId: uuidOf(906),
    generation: 1,
    expectedVersion: fenced.intent.version,
    code: "unknown",
    message: "the UCPath write outcome could not be observed",
    authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "probe", "mock seeded park"),
    now: SEEDED_NOW,
  });
}

export function terminalizeFailed(world: SeedWorld, run: RunRecord, failureId: string): void {
  const summary = "CRM onboarding dates were unavailable";
  const terminal = {
    failure: {
      failureId,
      fingerprint: FAILURE_FINGERPRINT,
      runId: run.envelope.runId,
      traceId: run.envelope.traceId,
      attempt: run.envelope.attempt,
      workflowId: run.envelope.workflow,
      nodeId: "crm-dates",
      taskId: "crm/read-onboarding-dates",
      code: "CRM_UNAVAILABLE",
      summary,
      transient: true,
      writeState: "not-attempted",
      causeChain: [{
        code: "CRM_UNAVAILABLE",
        summary: "CRM returned an unavailable response",
        role: "primary",
        transient: true,
      }],
      remediation: [{ kind: "retry-when-served", message: "Retry after CRM is available" }],
      occurredAt: SEEDED_NOW,
    },
    authorization: {
      kind: "failed",
      runId: run.envelope.runId,
      workflowId: run.envelope.workflow,
      attempt: run.envelope.attempt,
      descriptorVersion: run.envelope.descriptorVersion,
      contractFingerprint: run.envelope.contractFingerprint,
      expectedVersion: run.version,
      claim: claimOf(run),
      authorizedAt: SEEDED_NOW,
      failureId,
    },
  };
  const settled = world.omitFailureEvent === true
    ? world.database.runLifecycle.terminalizeFailure(personLookupDescriptor, terminal)
    : testRunService(world.database, world.clock).terminalize({
      kind: "failure",
      commandId: uuidOf(912),
      terminal,
    }, personLookupDescriptor);
  if (settled.state !== "applied") throw new Error(`seed failure settlement answered ${settled.state}`);
}

export function terminalizeDone(world: SeedWorld, run: RunRecord, _outboxId: string): void {
  const checkpoint = RunCheckpointRecordSchema.parse({
    workflowId: run.envelope.workflow,
    itemId: run.envelope.itemId,
    nodeId: "active-status",
    attempt: run.envelope.attempt,
    claimGeneration: 1,
    runId: run.envelope.runId,
    output: {
      schemaHash: deriveSchemaHash(ReadActiveStatus.output, "output"),
      value: PERSON_LOOKUP_ACTIVE,
    },
    descriptorVersion: run.envelope.descriptorVersion,
    contractFingerprint: CONTRACT_FINGERPRINT,
    implFingerprint: CONFIG_FINGERPRINT,
    provenance: [{ path: "state", source: "derived", observedAt: SEEDED_NOW, originalObservedAt: SEEDED_NOW }],
    writtenAt: SEEDED_NOW,
  });
  world.database.authority.runCheckpoints.insert(checkpoint);

  const identityEvidence = personLookupTerminalIdentityEvidence(run);
  for (const entry of identityEvidence) {
    if (entry.state === "resolved") world.database.authority.runCheckpoints.insert(entry.checkpoint);
  }
  const built = buildRunResult(
    personLookupDescriptor,
    run,
    [
      ...identityEvidence,
      { state: "resolved", nodeId: "active-status", checkpoint },
      { state: "not-run", nodeId: "crm-dates", reason: "condition-false" },
    ],
    { clock: manualClock(SEEDED_AT) },
  );
  const result = built.record;
  world.database.runLifecycle.terminalizeSuccess({
    result,
    authorization: {
      kind: "done",
      runId: result.runId,
      workflowId: result.workflowId,
      attempt: result.attempt,
      descriptorVersion: result.descriptorVersion,
      contractFingerprint: result.contractFingerprint,
      expectedVersion: run.version,
      claim: claimOf(run),
      authorizedAt: SEEDED_NOW,
      resultDigest: result.resultDigest,
    },
  }, built.authorization);
}
