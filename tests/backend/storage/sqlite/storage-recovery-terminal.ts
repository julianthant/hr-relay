import assert from "node:assert/strict";
import { buildRunResult } from "../../../../src/backend/runs/lifecycle/run-result.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { ReadActiveStatus } from "../../../../src/models/workflows/person-lookup/read-active-status.js";
import { PersonLookupCanonicalInput } from "../../../../src/workflows/person-lookup/workflow.js";
import { HASH_A, HASH_B, NOW, UUID_1, UUID_2, UUID_3, UUID_7, UUID_8 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { testWorkerPorts } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { PERSON_LOOKUP_ACTIVE, personLookupTerminalIdentityEvidence } from "../../../support/helpers/run-integration-world.js";
import { CLOCK, ownedAuthorityPath } from "./storage-recovery-state.js";

type TerminalRun = { runId: string; itemId: string; traceId: string; nodeId: "active-status" | "crm-dates" };
type RunningTerminal = ReturnType<typeof runningTerminalFixture>;

function admitTerminalWorker(database: AuthorityDatabase): string {
  const poolIndex = database.authority.workerSlots.list().length + 1;
  testWorkerPorts(database, CLOCK, { path: ownedAuthorityPath(database), descriptor: personLookupDescriptor, poolIndex });
  const member = database.authority.workerSlots.list().find((slot) => slot.poolIndex === poolIndex);
  assert.ok(member);
  return member.workerId;
}

function enqueueTerminalRun(database: AuthorityDatabase, target: TerminalRun): void {
  const activeConfig = database.authority.runtimeConfig.get();
  assert.ok(activeConfig);
  database.authority.runs.enqueue({
    ...QUEUED_RUN,
    envelope: {
      ...QUEUED_RUN.envelope,
      configSnapshotId: activeConfig.configSnapshotId, configFingerprint: activeConfig.configFingerprint,
      runId: target.runId, itemId: target.itemId, traceId: target.traceId,
      workflow: personLookupDescriptor.id, descriptorVersion: personLookupDescriptor.version,
      contractFingerprint: personLookupDescriptor.contractFingerprint,
    },
    input: {
      ...QUEUED_RUN.input,
      parsed: {
        schemaHash: deriveSchemaHash(PersonLookupCanonicalInput, "output"),
        protectedBindings: [],
        value: { mode: "search", crmCheck: true, emplId: "10873698", keepNonHdh: false, includeCrmDates: false },
      },
    },
  });
}

function runningTerminalFixture(database: AuthorityDatabase, target: TerminalRun) {
  const { runId, nodeId } = target;
  const workerId = admitTerminalWorker(database);
  enqueueTerminalRun(database, target);
  const claimed = database.authority.runs.claimNext({ workflow: personLookupDescriptor.id, workerId, now: NOW });
  if (claimed.state !== "claimed" || claimed.run.envelope.runId !== runId) {
    throw new Error(`terminal recovery fixture did not claim ${runId}`);
  }
  const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const validating = database.authority.runs.transition({
    runId, expectedVersion: claimed.run.version, claim,
    lifecycle: { state: "validating", workerId, claimedAt: NOW, heartbeatAt: NOW }, now: NOW,
  });
  if (validating.state !== "applied") throw new Error(`terminal recovery fixture did not validate ${runId}`);
  const running = database.authority.runs.transition({
    runId, expectedVersion: validating.run.version, claim,
    lifecycle: { state: "running", workerId, claimedAt: NOW, heartbeatAt: NOW, currentNodeId: nodeId }, now: NOW,
  });
  if (running.state !== "applied") throw new Error(`terminal recovery fixture did not run ${runId}`);
  return { run: running.run, claim };
}

function failRun(database: AuthorityDatabase, failed: RunningTerminal) {
  const envelope = failed.run.envelope;
  const failure = {
    failureId: UUID_8, fingerprint: HASH_B, runId: envelope.runId, traceId: envelope.traceId,
    attempt: envelope.attempt, workflowId: envelope.workflow, nodeId: "crm-dates", taskId: "crm/read-onboarding-dates",
    code: "CRM_UNAVAILABLE", summary: "CRM onboarding dates were unavailable", transient: true, writeState: "not-attempted",
    causeChain: [{ code: "CRM_UNAVAILABLE", summary: "CRM returned an unavailable response", role: "primary", transient: true }],
    remediation: [{ kind: "retry-when-served", message: "Retry after CRM is available" }],
    occurredAt: NOW,
  } as const;
  const failureAuthorization = {
    kind: "failed" as const, runId: envelope.runId, workflowId: envelope.workflow, attempt: envelope.attempt,
    descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint,
    expectedVersion: failed.run.version, claim: failed.claim, authorizedAt: NOW, failureId: failure.failureId,
  };
  database.runLifecycle.terminalizeFailure(personLookupDescriptor, { failure, authorization: failureAuthorization });
  return { failure, failureAuthorization };
}

function activeStatusCheckpoint(done: RunningTerminal) {
  const envelope = done.run.envelope;
  return RunCheckpointRecordSchema.parse({
    workflowId: envelope.workflow, itemId: envelope.itemId, nodeId: "active-status", attempt: envelope.attempt,
    claimGeneration: 1, runId: envelope.runId,
    output: { schemaHash: deriveSchemaHash(ReadActiveStatus.output, "output"), value: PERSON_LOOKUP_ACTIVE },
    descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint,
    implFingerprint: HASH_A,
    provenance: [{ path: "state", source: "derived", observedAt: NOW, originalObservedAt: NOW }],
    writtenAt: NOW,
  });
}

function completeRun(database: AuthorityDatabase, done: RunningTerminal) {
  const checkpoint = activeStatusCheckpoint(done);
  database.authority.runCheckpoints.insert(checkpoint);
  const identityEvidence = personLookupTerminalIdentityEvidence(done.run);
  for (const entry of identityEvidence) {
    if (entry.state === "resolved") database.authority.runCheckpoints.insert(entry.checkpoint);
  }
  const built = buildRunResult(personLookupDescriptor, done.run, [
    ...identityEvidence,
    { state: "resolved", nodeId: "active-status", checkpoint },
    { state: "not-run", nodeId: "crm-dates", reason: "condition-false" },
  ], { clock: CLOCK });
  const record = built.record;
  const successAuthorization = {
    kind: "done" as const, runId: record.runId, workflowId: record.workflowId, attempt: record.attempt,
    descriptorVersion: record.descriptorVersion, contractFingerprint: record.contractFingerprint,
    expectedVersion: done.run.version, claim: done.claim, authorizedAt: NOW, resultDigest: record.resultDigest,
  };
  database.runLifecycle.terminalizeSuccess({ result: record, authorization: successAuthorization }, built.authorization);
  return { result: record, successAuthorization };
}

export function seedTerminalAuthority(database: AuthorityDatabase) {
  const failed = failRun(database, runningTerminalFixture(database, { runId: UUID_1, itemId: UUID_3, traceId: "pl-170000-aaaa", nodeId: "crm-dates" }));
  const done = completeRun(database, runningTerminalFixture(database, { runId: UUID_2, itemId: UUID_7, traceId: "pl-170001-bbbb", nodeId: "active-status" }));
  return { ...failed, ...done };
}
