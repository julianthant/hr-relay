import { PERSON_LOOKUP_ACTIVE, personLookupTerminalIdentityEvidence } from "../support/helpers/run-integration-world.js";
import { CONFIG_SNAPSHOT } from "../support/fixtures/phase1c-contract-fixtures.js";
import { buildRunResult } from "../../src/backend/runs/lifecycle/run-result.js";
import { ReadActiveStatus } from "../../src/models/workflows/person-lookup/read-active-status.js";
import { deriveSchemaHash } from "../../src/models/validation/schema-bound-value.js";
import type { RunRecord } from "../../src/models/run/record.js";
import { RunClaimTokenSchema, type RunClaimToken } from "../../src/models/run/worker.js";
import { RunCheckpointRecordSchema } from "../../src/models/workflow/checkpoint.js";
import { personLookupDescriptor } from "../support/helpers/registered-workflows.js";
import { ID_SPACE, uuidOf, type SeedContext } from "./dashboard-run-seed.js";

const CONTRACT_FINGERPRINT = personLookupDescriptor.contractFingerprint;
const CONFIG_FINGERPRINT = CONFIG_SNAPSHOT.fingerprint;
const ACTIVE_STATUS_OUTPUT_HASH = deriveSchemaHash(ReadActiveStatus.output, "output");
const FAILURE_FINGERPRINT = "c".repeat(64);

export function taskSpan(
  context: SeedContext,
  run: RunRecord,
  node: string,
  outcome?: "done" | "failed" | "skipped",
): void {
  const traceId = run.envelope.traceId;
  const base = {
    ts: run.envelope.enqueuedAt,
    workflow: run.envelope.workflow,
    runId: run.envelope.runId,
    attempt: 1,
    traceId,
  } as const;
  context.spans.emit({
    ...base,
    t: "span.started",
    kind: "task",
    spanPath: `${traceId}/${node}#1`,
    parentSpanPath: traceId,
    name: node,
  });
  if (outcome !== undefined) {
    context.spans.emit({ ...base, t: "span.ended", kind: "task", spanPath: `${traceId}/${node}#1`, outcome });
  }
}

export function claimOf(run: RunRecord): RunClaimToken {
  if (!("workerId" in run.lifecycle)) {
    throw new Error(`run ${run.envelope.runId} holds no claim to authorize a terminal transition`);
  }
  return RunClaimTokenSchema.parse({ workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration });
}

export function terminalizeFailed(context: SeedContext, run: RunRecord, seed: number): void {
  const now = run.envelope.enqueuedAt;
  context.database.runLifecycle.terminalizeFailure(personLookupDescriptor, {
    failure: {
      failureId: uuidOf(ID_SPACE.failure + seed),
      fingerprint: FAILURE_FINGERPRINT,
      runId: run.envelope.runId,
      traceId: run.envelope.traceId,
      attempt: run.envelope.attempt,
      workflowId: run.envelope.workflow,
      nodeId: "crm-dates",
      taskId: "crm/read-onboarding-dates",
      code: "CRM_UNAVAILABLE",
      summary: "CRM onboarding dates were unavailable",
      transient: true,
      writeState: "not-attempted",
      causeChain: [{
        code: "CRM_UNAVAILABLE",
        summary: "CRM returned an unavailable response",
        role: "primary",
        transient: true,
      }],
      remediation: [{ kind: "retry-when-served", message: "Retry after CRM is available" }],
      occurredAt: now,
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
      authorizedAt: now,
      failureId: uuidOf(ID_SPACE.failure + seed),
    },
  });
}

export function terminalizeDone(context: SeedContext, run: RunRecord, now = run.envelope.enqueuedAt): void {
  const checkpoint = RunCheckpointRecordSchema.parse({
    workflowId: run.envelope.workflow,
    itemId: run.envelope.itemId,
    nodeId: "active-status",
    attempt: run.envelope.attempt,
    claimGeneration: 1,
    runId: run.envelope.runId,
    output: {
      schemaHash: ACTIVE_STATUS_OUTPUT_HASH,
      value: PERSON_LOOKUP_ACTIVE,
    },
    descriptorVersion: run.envelope.descriptorVersion,
    contractFingerprint: CONTRACT_FINGERPRINT,
    implFingerprint: CONFIG_FINGERPRINT,
    provenance: [{ path: "state", source: "derived", observedAt: now, originalObservedAt: now }],
    writtenAt: now,
  });
  context.database.authority.runCheckpoints.insert(checkpoint);

  const identityEvidence = personLookupTerminalIdentityEvidence(run);
  for (const entry of identityEvidence) {
    if (entry.state === "resolved") context.database.authority.runCheckpoints.insert(entry.checkpoint);
  }
  const built = buildRunResult(personLookupDescriptor, run,
    [
      ...identityEvidence,
      { state: "resolved", nodeId: "active-status", checkpoint },
      { state: "not-run", nodeId: "crm-dates", reason: "condition-false" },
    ],
    { clock: context.clock },
  );
  const result = built.record;
  context.database.runLifecycle.terminalizeSuccess({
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
      authorizedAt: now,
      resultDigest: result.resultDigest,
    },
  }, built.authorization);
}

export function cancel(context: SeedContext, run: RunRecord): void {
  const now = run.envelope.enqueuedAt;
  const applied = context.database.authority.runs.transition({
    runId: run.envelope.runId,
    expectedVersion: run.version,
    claim: claimOf(run),
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now },
    now,
  });
  if (applied.state !== "applied") throw new Error(`the perf seed's cancel transition answered ${applied.state}`);
}
