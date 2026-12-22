import assert from "node:assert/strict";
import { it } from "vitest";
import { readSmartHrLookupResult } from "../../../src/backend/assistant/ucpath-check-evidence.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { deriveRunResultDigest, deriveTerminalDependencyDigest, RunResultRecordSchema } from "../../../src/models/run/result.js";
import { UcpathSearchTransactions } from "../../../src/models/systems/ucpath/search-transactions.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { QUEUED_RUN } from "../../support/fixtures/phase1f-run-fixtures.js";

it("reads the retained Smart HR result and exposes only the transaction suffix, status and dates", () => {
  const lookup = UcpathSearchTransactions.example;
  const workflow = { id: "ucpath-transaction-lookup", version: 1 };
  const { createdAt, input } = QUEUED_RUN;
  const envelope = { ...QUEUED_RUN.envelope, workflow: workflow.id, descriptorVersion: workflow.version, dryRun: false };
  const result = { schemaHash: deriveSchemaHash(UcpathSearchTransactions.output, "output"), value: lookup };
  const receipt = RunResultRecordSchema.parse({
    runId: envelope.runId, workflowId: envelope.workflow, attempt: envelope.attempt,
    descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint,
    configFingerprint: envelope.configFingerprint, configSnapshotId: envelope.configSnapshotId,
    resultSchemaHash: result.schemaHash, result, resultDigest: deriveRunResultDigest(result),
    dependencyDigest: deriveTerminalDependencyDigest([]), dependencies: [], createdAt,
  });
  const run = RunRecordSchema.parse({
    ...QUEUED_RUN, envelope, version: 2, claimGeneration: 1,
    input: { ...input, parsed: { ...input.parsed, value: { source: lookup.source, emplId: lookup.emplId } } },
    lifecycle: { state: "terminal", outcome: "done", endedAt: createdAt },
    completion: { kind: "done", resultDigest: receipt.resultDigest, schemaVersion: 1,
      claim: { workerId: "fixture-worker", claimGeneration: 1 }, expectedVersion: 1, authorizedAt: createdAt },
  });
  const repositories = { runResults: { get: () => receipt } };
  assert.deepEqual(readSmartHrLookupResult(repositories, run, workflow), {
    source: "smart-hr", state: "matched", observedAt: lookup.observedAt,
    rows: [{ transactionLastFour: "4567", approvalStatus: "Pending", startDate: "07/01/2026", submittedAt: "06/30/26 9:12:34.123456AM" }],
  });
  assert.throws(() => readSmartHrLookupResult(repositories, {
    ...run, envelope: { ...run.envelope, attempt: run.envelope.attempt + 1 },
  }, workflow), /ASSISTANT_READ_UNAVAILABLE/u);
  assert.throws(() => readSmartHrLookupResult(repositories, {
    ...run, input: { ...run.input, parsed: { ...run.input.parsed, value: { source: "smart-hr", emplId: "10000002" } } },
  }, workflow), /ASSISTANT_READ_UNAVAILABLE/u);
});
