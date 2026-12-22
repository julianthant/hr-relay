import assert from "node:assert/strict";
import { it } from "vitest";
import { readSmartHrLookupResult } from "../../../src/backend/assistant/ucpath-check-evidence.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { deriveRunResultDigest, deriveTerminalDependencyDigest, RunResultRecordSchema } from "../../../src/models/run/result.js";
import { UcpathSearchTransactions } from "../../../src/models/systems/ucpath/search-transactions.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { PositiveIntSchema } from "../../../src/rules/identity/ids.js";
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
    scannedRowCount: 1, appliedFilters: [], excludedByFilter: [],
    rows: [{ transactionLastFour: "4567", approvalStatus: "Pending", startDate: "07/01/2026", submittedAt: "06/30/26 9:12:34.123456AM" }],
  });
  assert.throws(() => readSmartHrLookupResult(repositories, {
    ...run, envelope: { ...run.envelope, attempt: PositiveIntSchema.parse(run.envelope.attempt + 1) },
  }, workflow), /ASSISTANT_READ_UNAVAILABLE/u);
  assert.throws(() => readSmartHrLookupResult(repositories, {
    ...run, input: { ...run.input, parsed: { ...run.input.parsed, value: { source: "smart-hr", emplId: "10000002" } } },
  }, workflow), /ASSISTANT_READ_UNAVAILABLE/u);
});

it("returns an unfiltered no-match without rows", () => {
  const lookup = UcpathSearchTransactions.output.parse({
    source: "smart-hr", emplId: "10000001", observedAt: "2026-07-01T18:00:00.000Z",
    state: "no-match", rows: [], scannedRowCount: 0, appliedFilters: [], excludedByFilter: [],
  });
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
  const published = readSmartHrLookupResult({ runResults: { get: () => receipt } }, run, workflow);
  assert.deepEqual(published, {
    source: "smart-hr", state: "no-match", observedAt: lookup.observedAt,
    scannedRowCount: 0, appliedFilters: [], excludedByFilter: [],
  });
  assert.equal("rows" in (published ?? {}), false);
});

it("returns filtered no-match counts without rows, action text or an exact transaction number", () => {
  const lookup = UcpathSearchTransactions.output.parse({
    source: "smart-hr", emplId: "10000001", observedAt: "2026-07-01T18:00:00.000Z",
    state: "filtered-no-match", rows: [], scannedRowCount: 12, appliedFilters: ["status"],
    excludedByFilter: [{ filter: "status", excludedCount: 12 }],
  });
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
    input: { ...input, parsed: { ...input.parsed, value: { source: lookup.source, emplId: lookup.emplId, status: "Approved" } } },
    lifecycle: { state: "terminal", outcome: "done", endedAt: createdAt },
    completion: { kind: "done", resultDigest: receipt.resultDigest, schemaVersion: 1,
      claim: { workerId: "fixture-worker", claimGeneration: 1 }, expectedVersion: 1, authorizedAt: createdAt },
  });
  const published = readSmartHrLookupResult({ runResults: { get: () => receipt } }, run, workflow);
  assert.deepEqual(published, {
    source: "smart-hr", state: "filtered-no-match", observedAt: lookup.observedAt,
    scannedRowCount: 12, appliedFilters: ["status"], excludedByFilter: [{ filter: "status", excludedCount: 12 }],
  });
  assert.equal(JSON.stringify(published).includes("T1234567"), false);
  assert.equal(JSON.stringify(published).includes("TER"), false);
});
