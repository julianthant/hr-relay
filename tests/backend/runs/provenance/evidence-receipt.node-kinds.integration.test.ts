import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "vitest";
import { ZodError } from "zod";
import {
  deriveRunEvidenceReceipt,
  ensureRunEvidenceReceipt,
  type EvidenceReceiptStore,
} from "../../../../src/backend/runs/provenance/evidence-receipt.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import {
  createRunTerminalEvidenceResult, deriveCheckpointOutputDigest, deriveTerminalDependencyDigest,
  deriveTerminalFailureDigest, RunResultRecordSchema, terminalEvidenceResult,
} from "../../../../src/models/run/result.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { deriveTraceId } from "../../../../src/rules/identity/identifiers.js";
import { FingerprintSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import type { RunEvidenceReceipt } from "../../../../src/models/trust/evidence.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { SeparationsKualiFinalizationCanonicalInput } from "../../../../src/workflows/separations/steps/kuali-finalization/step.js";
import { HASH_B as CONFIG_FINGERPRINT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { kualiReceiptEvidence } from "../../../support/fixtures/kuali-receipt-fixture.js";
import { uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { EXIT_RUN_ID, identityGateReceiptEvidence, seedPersonLookupExitRun } from "../../../support/fixtures/receipt-run-fixtures.js";
import {
  closePersonLookupReceiptDatabase,
  openPersonLookupReceiptDatabase,
} from "../../../support/helpers/backend/person-lookup-receipt-database.js";
import { createStepOmissionTestWorld } from "../../../support/helpers/backend/step-omission-world.js";
import { trustWorld } from "../../../support/helpers/backend/trust-authority-fixture.js";
import {
  personLookupDescriptor,
  separationsIdentityCheckDescriptor,
  separationsKualiFinalizationDescriptor,
} from "../../../support/helpers/registered-workflows.js";

function assertWholeReceipt(receipt: RunEvidenceReceipt, expectedSha256: string): void {
  const digest = createHash("sha256").update(canonicalJsonStringify(receipt)).digest("hex");
  assert.equal(digest, expectedSha256, "canonical receipt bytes changed");
}

const KUALI_CONTRACT = "969ff4e923d5f80c82d6830971623b9ea35b8c34da1444b437eadf1c3069b725";
const IDENTITY_CONTRACT = "714f29e96c8bb1e58807de24365c01ab7cfba4b3a099dee85590314e8bf29588";
const LOOKUP_CONTRACT = "8826a4321925a8f0f36ce2df5ab29295a551bb1b97f9f5380cb1f72f6b592e80";
const SEARCH_OUTPUT = "80dc9d30ab77b25c55967d66c546cfeb2bdbc1986338a77cd66ddf99951e1873";
const IDENTITY_OUTPUT = "1a1abadaf135d4a40ba9ab6b036af54815e6d9aa184383632b9c57b500f30ca2";

function historicalSuccess(runInput: unknown, resultInput: unknown, rows: readonly unknown[]) {
  const run = RunRecordSchema.parse(runInput);
  const result = RunResultRecordSchema.parse(resultInput);
  const lookup = run.envelope.workflow === personLookupDescriptor.id;
  assert.ok(lookup || run.envelope.workflow === separationsIdentityCheckDescriptor.id);
  const contractFingerprint = lookup ? LOOKUP_CONTRACT : IDENTITY_CONTRACT;
  assert.equal(result.contractFingerprint, run.envelope.contractFingerprint);
  const records = rows.map(row => RunCheckpointRecordSchema.parse(row));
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
    run: { ...run, envelope: { ...run.envelope, ...identity } },
    result: { ...result, ...identity, dependencies, dependencyDigest: deriveTerminalDependencyDigest(dependencies) },
    checkpoints,
  };
}

it("pins the whole receipt for a verified write", () => {
  const { receipt } = deriveRunEvidenceReceipt({
    descriptor: separationsKualiFinalizationDescriptor,
    ...kualiReceiptEvidence({ contractFingerprint: KUALI_CONTRACT }),
  });

  assert.equal(receipt.actions.find(action => action.kind === "commit")?.writeState, "verified");
  assertWholeReceipt(receipt, "b32fb885776eac65baa522653d18bd6a2000df271dac3c11291ac4ae445a1d45");
});

it("pins the whole receipt for an operator-approved gate", () => {
  const { run, result, checkpoints, gateResults } = identityGateReceiptEvidence();
  const { receipt } = deriveRunEvidenceReceipt({
    descriptor: separationsIdentityCheckDescriptor, ...historicalSuccess(run, result, checkpoints), gateResults,
  });

  assert.equal(receipt.decisions.find(decision => decision.kind === "gate")?.outcome, "approved");
  assertWholeReceipt(receipt, "ffd1247844952453281d5d10908cad0012ff272775b543193c0ea648debb4344");
});

it("pins the whole receipt for an operator-asserted node", async () => {
  const omissions = createStepOmissionTestWorld();
  try {
    const { run, result, checkpoints } = await omissions.omittedStepFixture();
    const { receipt } = deriveRunEvidenceReceipt({
      descriptor: personLookupDescriptor,
      ...historicalSuccess(run, result, checkpoints),
    });

    const assertion = receipt.verification.find(row => row.obligation === `node.${omissions.ASSERTED_NODE}`);
    assert.equal(assertion?.verdict, "present");
    assertWholeReceipt(receipt, "262728d3b834b0ae06a503bab38dd86e8c57104f11ea6a83cafb6259b313fbfa");
  } finally {
    await omissions.cleanup();
  }
});

it("pins the whole receipt for checkpoint reuse across claims", async () => {
  const database = await openPersonLookupReceiptDatabase([], [], "receipt-node-kinds-", "checkpoint-reuse-test");
  try {
    const seeded = seedPersonLookupExitRun(database);
    const { receipt } = deriveRunEvidenceReceipt({
      descriptor: personLookupDescriptor,
      ...historicalSuccess(seeded.run, database.authority.runResults.get(EXIT_RUN_ID), seeded.checkpoints),
    });

    const reused = receipt.reuse.find(row => row.kind === "checkpoint");
    assert.equal(reused?.ageMs, 272_000);
    assertWholeReceipt(receipt, "6da6c5ef0a4b8fedacaa805a7de5db80355cc67e3a39b713d80537214838002e");
  } finally {
    await closePersonLookupReceiptDatabase(database);
  }
});

it("pins the whole receipt for a terminal failure", async () => {
  const world = await trustWorld();
  try {
    const run = world.fail(world.create(1), 2);
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    const { failureId } = run.lifecycle;
    assert.ok(failureId);
    const stored = world.database.authority.runResults.get(run.envelope.runId);
    const original = world.database.authority.failures.get(failureId);
    assert.ok(stored && original);
    const evidence = terminalEvidenceResult(stored);
    assert.ok(evidence?.kind === "failed-evidence");
    assert.equal(evidence.failureDigest, deriveTerminalFailureDigest(original));
    assert.equal(stored.contractFingerprint, run.envelope.contractFingerprint);
    assert.equal(original.runId, run.envelope.runId);
    assert.equal(original.traceId, run.envelope.traceId);
    const runId = RunIdSchema.parse(uuidOf(900));
    const traceId = deriveTraceId(personLookupDescriptor.code, runId, world.world.clock);
    const contractFingerprint = FingerprintSchema.parse(LOOKUP_CONTRACT);
    const failure = { ...original, runId, traceId };
    const pinned = RunRecordSchema.parse({ ...run, envelope: {
      ...run.envelope, runId, traceId, contractFingerprint, configFingerprint: CONFIG_FINGERPRINT,
    } });
    const { receipt } = deriveRunEvidenceReceipt({
      descriptor: personLookupDescriptor,
      run: pinned,
      result: createRunTerminalEvidenceResult(pinned, {
        ...evidence, authorization: { ...evidence.authorization, runId, contractFingerprint },
        failureDigest: deriveTerminalFailureDigest(failure),
      }),
      failure,
      checkpoints: [],
    });

    assert.deepEqual(receipt.failure, { state: "present", value: failureId });
    assertWholeReceipt(receipt, "9758660a9d858870be0480b0c241b18395fe55d2bca58086055a9af6382f0d88");
  } finally {
    await world.dispose();
  }
});

it("pins the whole receipt when a declared obligation finds a mismatch", () => {
  const evidence = kualiReceiptEvidence({ contractFingerprint: KUALI_CONTRACT });
  const run = RunRecordSchema.parse(evidence.run);
  const canonical = SeparationsKualiFinalizationCanonicalInput.parse(run.input.parsed.value);
  const mismatched = { ...canonical, timekeeperName: "Different Fixture Timekeeper" };
  const { receipt } = deriveRunEvidenceReceipt({
    descriptor: separationsKualiFinalizationDescriptor,
    ...evidence,
    run: { ...run, input: { ...run.input, raw: mismatched, parsed: { ...run.input.parsed, value: mismatched } } },
  });

  const obligation = receipt.verification.find(row => row.obligation === "write.timekeeper-matches-request");
  assert.equal(obligation?.verdict, "ambiguous");
  assert.equal(receipt.result, "partial");
  assertWholeReceipt(receipt, "b738676b5df41e459e60a6fa3e33c0660c2ce99646540cf1777e9753e4fcb772");
});

it("refuses a malformed stored run before reading other evidence or inserting a receipt", () => {
  const run = RunRecordSchema.parse(kualiReceiptEvidence().run);
  const runId = run.envelope.runId;
  const unexpectedAccess = () => assert.fail("the receipt store was accessed after the malformed run was read");
  const store: EvidenceReceiptStore = {
    getRun: id => {
      assert.equal(id, runId);
      return { ...run, version: String(run.version) };
    },
    getResult: unexpectedAccess,
    getFailure: unexpectedAccess,
    listCheckpointsByRun: unexpectedAccess,
    listWritesByRun: unexpectedAccess,
    listGateResultsByRun: unexpectedAccess,
    findReceiptByRun: unexpectedAccess,
    insertReceipt: unexpectedAccess,
  };

  assert.throws(() => ensureRunEvidenceReceipt(store, separationsKualiFinalizationDescriptor, runId), error => {
    assert.ok(error instanceof ZodError);
    assert.deepEqual(error.issues.map(issue => issue.path), [["version"]]);
    return true;
  });
});
