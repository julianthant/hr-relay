import assert from "node:assert/strict";
import { deriveRunEvidenceReceipt, type ReceiptBuildInput } from "../../../src/backend/runs/provenance/evidence-receipt.js";
import { RunRecordSchema, type RunRecord } from "../../../src/models/run/record.js";
import {
  createRunTerminalEvidenceResult, deriveCheckpointOutputDigest, deriveTerminalDependencyDigest,
  deriveTerminalFailureDigest, RunResultRecordSchema, type RunResultRecord, terminalEvidenceResult,
} from "../../../src/models/run/result.js";
import { RunCheckpointRecordSchema } from "../../../src/models/workflow/checkpoint.js";
import { deriveTraceId } from "../../../src/rules/identity/identifiers.js";
import { FingerprintSchema, RunIdSchema } from "../../../src/rules/identity/ids.js";
import type { FailureRecord } from "../../../src/models/trust/failure.js";
import type { Clock } from "../../../src/rules/time/clock.js";
import { uuidOf } from "../helpers/backend/dashboard-run-seeds.js";
import { personLookupDescriptor, separationsIdentityCheckDescriptor } from "../helpers/registered-workflows.js";

export const CONFIG_FINGERPRINT = "b".repeat(64);
export const IMPL_FINGERPRINT = "c".repeat(64);
export const INGRESS_SCHEMA_HASH = "a".repeat(64);
export const CONFIG_SNAPSHOT_ID = "44444444-4444-4444-8444-444444444444";

export function provenance(
  paths: readonly string[],
  source: "live" | "derived",
  observedAt: string,
): readonly unknown[] {
  return paths.map((path) => ({
    path,
    source,
    observedAt,
    originalObservedAt: observedAt,
  }));
}

const IDENTITY_CONTRACT = "714f29e96c8bb1e58807de24365c01ab7cfba4b3a099dee85590314e8bf29588";
const LOOKUP_CONTRACT = "8826a4321925a8f0f36ce2df5ab29295a551bb1b97f9f5380cb1f72f6b592e80";
const SEARCH_OUTPUT = "80dc9d30ab77b25c55967d66c546cfeb2bdbc1986338a77cd66ddf99951e1873";
const IDENTITY_OUTPUT = "1a1abadaf135d4a40ba9ab6b036af54815e6d9aa184383632b9c57b500f30ca2";

export function historicalSuccess(input: ReceiptBuildInput) {
  deriveRunEvidenceReceipt(input);
  const run = RunRecordSchema.parse(input.run);
  const result = RunResultRecordSchema.parse(input.result);
  const lookup = run.envelope.workflow === personLookupDescriptor.id;
  assert.ok(lookup || run.envelope.workflow === separationsIdentityCheckDescriptor.id);
  const contractFingerprint = lookup ? LOOKUP_CONTRACT : IDENTITY_CONTRACT;
  assert.equal(result.contractFingerprint, run.envelope.contractFingerprint);
  const records = input.checkpoints.map(row => RunCheckpointRecordSchema.parse(row));
  const checkpoints = records.map(record => {
    let schemaHash: string = record.output.schemaHash;
    if (lookup && record.nodeId === "searching") schemaHash = SEARCH_OUTPUT;
    if (lookup && (record.nodeId === "search-identity" || record.nodeId === "crm-identity")) schemaHash = IDENTITY_OUTPUT;
    assert.equal(record.contractFingerprint, run.envelope.contractFingerprint);
    return { ...record, contractFingerprint, output: { ...record.output, schemaHash } };
  });
  const dependencies = result.dependencies.map(dependency => {
    if (dependency.state !== "resolved") return dependency;
    const index = records.findIndex(row => row.nodeId === dependency.nodeId && row.attempt === dependency.checkpoint.attempt
      && row.runId === dependency.checkpoint.runId && row.claimGeneration === dependency.checkpoint.claimGeneration);
    const original = records[index];
    const checkpoint = checkpoints[index];
    assert.ok(original && checkpoint);
    assert.equal(dependency.contractFingerprint, original.contractFingerprint);
    assert.equal(dependency.outputSchemaHash, original.output.schemaHash);
    assert.equal(dependency.outputDigest, deriveCheckpointOutputDigest(original.output));
    return { ...dependency, contractFingerprint, outputSchemaHash: checkpoint.output.schemaHash,
      outputDigest: deriveCheckpointOutputDigest(checkpoint.output) };
  });
  const identity = { contractFingerprint, configFingerprint: CONFIG_FINGERPRINT };
  return {
    ...input,
    run: { ...run, envelope: { ...run.envelope, ...identity } },
    result: { ...result, ...identity, dependencies, dependencyDigest: deriveTerminalDependencyDigest(dependencies) },
    checkpoints,
  };
}

export function historicalFailure(run: RunRecord, stored: RunResultRecord, original: FailureRecord, clock: Clock) {
  deriveRunEvidenceReceipt({
    descriptor: personLookupDescriptor, run, result: stored, failure: original, checkpoints: [],
  });
  const evidence = terminalEvidenceResult(stored);
  assert.ok(evidence?.kind === "failed-evidence");
  assert.equal(evidence.failureDigest, deriveTerminalFailureDigest(original));
  assert.equal(stored.contractFingerprint, run.envelope.contractFingerprint);
  assert.equal(original.runId, run.envelope.runId);
  assert.equal(original.traceId, run.envelope.traceId);
  const runId = RunIdSchema.parse(uuidOf(900));
  const traceId = deriveTraceId(personLookupDescriptor.code, runId, clock);
  const contractFingerprint = FingerprintSchema.parse(LOOKUP_CONTRACT);
  const failure = { ...original, runId, traceId };
  const pinned = RunRecordSchema.parse({ ...run, envelope: {
    ...run.envelope, runId, traceId, contractFingerprint, configFingerprint: CONFIG_FINGERPRINT,
  } });
  return {
    descriptor: personLookupDescriptor,
    run: pinned,
    result: createRunTerminalEvidenceResult(pinned, {
      ...evidence, authorization: { ...evidence.authorization, runId, contractFingerprint },
      failureDigest: deriveTerminalFailureDigest(failure),
    }),
    failure,
    checkpoints: [],
  };
}
