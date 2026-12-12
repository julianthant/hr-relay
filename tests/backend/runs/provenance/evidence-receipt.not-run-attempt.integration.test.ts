import assert from "node:assert/strict";
import { it } from "vitest";
import { buildRunResult } from "../../../../src/backend/runs/lifecycle/run-result.js";
import { deriveRunEvidenceReceipt } from "../../../../src/backend/runs/provenance/evidence-receipt.js";
import { jsonLeafPaths } from "../../../../src/backend/runs/provenance/task-provenance.js";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { CrmReadOnboardingDates } from "../../../../src/models/systems/crm/read-onboarding-dates.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { ReadActiveStatus } from "../../../../src/models/workflows/person-lookup/read-active-status.js";
import { PersonLookupResultSchema } from "../../../../src/models/workflows/person-lookup/result.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { PersonLookupCanonicalInput } from "../../../../src/workflows/person-lookup/workflow.js";
import { HASH_B } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { EXIT_EID, EXIT_TERMINAL_AT } from "../../../support/fixtures/receipt-run-fixtures.js";
import { createCapabilityWiringTestWorld } from "../../../support/helpers/backend/capability-wiring-world.js";
import { closePersonLookupReceiptDatabase, openPersonLookupReceiptDatabase } from "../../../support/helpers/backend/person-lookup-receipt-database.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { PERSON_LOOKUP_ACTIVE, personLookupTerminalIdentityEvidence } from "../../../support/helpers/run-integration-world.js";

const employmentDate = "2026-07-15";
const descriptor = personLookupDescriptor;
const at = EXIT_TERMINAL_AT;
const secondRunId = "18810000-0000-4000-8000-000000000002";

function settleAttempt(database: AuthorityDatabase, runId: string, attempt: number, includeCrmDates: boolean) {
  const { runs, runCheckpoints, runtimeConfig, workerSlots } = database.authority;
  const config = runtimeConfig.get();
  const workerId = workerSlots.list(descriptor.id)[0]?.workerId;
  assert.ok(config && workerId);
  runs.enqueue({
    ...QUEUED_RUN,
    envelope: { ...QUEUED_RUN.envelope, runId, traceId: `pl-001113-000${attempt}`, attempt,
      descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
      configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId, enqueuedAt: at },
    input: { ...QUEUED_RUN.input, raw: { emplId: EXIT_EID, includeCrmDates },
      parsed: { ...QUEUED_RUN.input.parsed, schemaHash: deriveSchemaHash(PersonLookupCanonicalInput, "output"),
        value: PersonLookupCanonicalInput.parse({ ...QUEUED_RUN.input.parsed.value, includeCrmDates }) } },
    createdAt: at, updatedAt: at,
  });
  const claimed = runs.claimNext({ workflow: descriptor.id, workerId, now: at });
  assert.equal(claimed.state, "claimed");
  const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const owner = { workerId, claimedAt: at, heartbeatAt: at };
  const validating = runs.transition({ runId, expectedVersion: claimed.run.version, claim, now: at,
    lifecycle: { state: "validating", ...owner } });
  assert.equal(validating.state, "applied");
  const running = runs.transition({ runId, expectedVersion: validating.run.version, claim, now: at,
    lifecycle: { state: "running", ...owner, currentNodeId: "crm-dates" } });
  assert.equal(running.state, "applied");
  const { run } = running;

  function resolved(nodeId: string, outputSchema: Parameters<typeof deriveSchemaHash>[0],
    value: Parameters<typeof jsonLeafPaths>[0], source: "derived" | "live") {
    const checkpoint = RunCheckpointRecordSchema.parse({
      workflowId: descriptor.id, itemId: run.envelope.itemId, runId, nodeId, attempt, claimGeneration: run.claimGeneration,
      descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint, implFingerprint: HASH_B,
      output: { schemaHash: deriveSchemaHash(outputSchema, "output"), value },
      provenance: jsonLeafPaths(value).map(path => ({ path, source, observedAt: at, originalObservedAt: at })),
      writtenAt: at,
    });
    return { state: "resolved" as const, nodeId, checkpoint };
  }

  const evidence = [
    ...personLookupTerminalIdentityEvidence(run),
    resolved("active-status", ReadActiveStatus.output,
      { ...PERSON_LOOKUP_ACTIVE, datesEid: includeCrmDates ? EXIT_EID : null }, "derived"),
    includeCrmDates
      ? resolved("crm-dates", CrmReadOnboardingDates.output,
        { state: "read", emplId: EXIT_EID, employmentDate, oathDate: null, reason: "" }, "live")
      : { state: "not-run", nodeId: "crm-dates", reason: "condition-false" },
  ];
  for (const dependency of evidence) if ("checkpoint" in dependency) runCheckpoints.insert(dependency.checkpoint);
  const built = buildRunResult(descriptor, run, evidence, { clock: manualClock(new Date(at)) });
  const { resultDigest, workflowId, descriptorVersion, contractFingerprint } = built.record;
  return database.runLifecycle.terminalizeSuccess({
    result: built.record,
    authorization: { kind: "done", runId, workflowId, attempt, descriptorVersion, contractFingerprint,
      expectedVersion: run.version, claim, authorizedAt: at, resultDigest },
  }, built.authorization).run;
}

it("reports CRM dates as not run when only an earlier attempt read them", async () => {
  const database = await openPersonLookupReceiptDatabase([], [], "receipt-not-run-", "receipt-not-run-test");
  try {
    const first = settleAttempt(database, QUEUED_RUN.envelope.runId, 1, true);
    const second = settleAttempt(database, secondRunId, 2, false);
    const { envelope } = second;
    const { runCheckpoints, runResults } = database.authority;
    const checkpoints = runCheckpoints.listByItem(envelope.workflow, envelope.itemId);
    const result = runResults.get(envelope.runId);
    assert.equal(PersonLookupResultSchema.parse(runResults.get(first.envelope.runId)?.result.value).crmDates.state, "included");
    assert.equal(PersonLookupResultSchema.parse(result?.result.value).crmDates.state, "not-requested");
    const receipts = createReceiptService({ database, runReader: createTrustRunReader(database), descriptors: [descriptor] });
    const direct = deriveRunEvidenceReceipt({ descriptor, run: second, result, checkpoints }).receipt;
    const stored = receipts.ensureReceipt(envelope.runId);

    assert.deepEqual([direct, stored].map(receipt =>
      receipt.verification.find(row => row.obligation === "node.crm-dates")?.verdict), ["absent", "absent"]);
    for (const receipt of [direct, stored]) {
      assert.ok(receipt.decisions.some(decision => decision.outcome === "not-taken"
        && decision.reason.includes('node "crm-dates" did not run')));
      assert.ok(receipt.actions.every(action => action.taskId !== CrmReadOnboardingDates.id));
      assert.ok(!JSON.stringify(receipt).includes(employmentDate));
    }
    const wiring = createCapabilityWiringTestWorld();
    const revised = wiring.fixtureDescriptor(descriptor.id, descriptor.code, wiring.providersOnlyContract);
    const historical = createReceiptService({ database, runReader: createTrustRunReader(database), descriptors: [revised] });
    assert.deepEqual(historical.ensureReceipt(envelope.runId), stored);
  } finally {
    await closePersonLookupReceiptDatabase(database);
  }
});

it("uses the cited checkpoint identity and refuses a checkpoint that contradicts a current skip", async () => {
  const database = await openPersonLookupReceiptDatabase([], [], "receipt-not-run-", "receipt-not-run-test");
  try {
    settleAttempt(database, QUEUED_RUN.envelope.runId, 1, true);
    const run = settleAttempt(database, secondRunId, 2, false);
    const { envelope } = run;
    const { runCheckpoints, runResults } = database.authority;
    const checkpoints = runCheckpoints.listByItem(envelope.workflow, envelope.itemId);
    const input = { descriptor, run, checkpoints, result: runResults.get(envelope.runId) };
    const active = checkpoints.find(row => row.nodeId === "active-status" && row.runId === envelope.runId);
    const earlierDates = checkpoints.find(row => row.nodeId === "crm-dates");
    assert.ok(active && earlierDates);
    const otherClaim = { ...active, claimGeneration: active.claimGeneration + 1 };
    assert.deepEqual(deriveRunEvidenceReceipt({ ...input, checkpoints: [...checkpoints, otherClaim] }).receipt,
      deriveRunEvidenceReceipt(input).receipt);
    assert.throws(() => deriveRunEvidenceReceipt({
      ...input, checkpoints: [...checkpoints.filter(row => row !== active), otherClaim],
    }), /receipt-checkpoint-citation-mismatch: active-status/u);
    assert.throws(() => deriveRunEvidenceReceipt({
      ...input,
      checkpoints: [...checkpoints, { ...earlierDates, runId: envelope.runId, attempt: envelope.attempt }],
    }), /receipt-not-run-conflict: crm-dates/u);
  } finally {
    await closePersonLookupReceiptDatabase(database);
  }
});
