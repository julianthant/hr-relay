import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "vitest";
import { ZodError } from "zod";
import {
  deriveRunEvidenceReceipt,
  ensureRunEvidenceReceipt,
  type EvidenceReceiptStore,
} from "../../../../src/backend/runs/provenance/evidence-receipt.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import type { RunResultRecord } from "../../../../src/models/run/result.js";
import type { RunEvidenceReceipt } from "../../../../src/models/trust/evidence.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { SeparationsKualiFinalizationCanonicalInput } from "../../../../src/workflows/separations/steps/kuali-finalization/step.js";
import { HASH_B as CONFIG_FINGERPRINT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { kualiReceiptEvidence } from "../../../support/fixtures/kuali-receipt-fixture.js";
import { EXIT_RUN_ID, identityGateReceiptEvidence, seedPersonLookupExitRun } from "../../../support/fixtures/receipt-run-fixtures.js";
import {
  closePersonLookupReceiptDatabase,
  openPersonLookupReceiptDatabase,
} from "../../../support/helpers/backend/person-lookup-receipt-database.js";
import { createStepOmissionTestWorld } from "../../../support/helpers/backend/step-omission-world.js";
import { trustWorld } from "../../../support/helpers/backend/trust-authority-fixture.js";
import { uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import {
  personLookupDescriptor,
  separationsIdentityCheckDescriptor,
  separationsKualiFinalizationDescriptor,
} from "../../../support/helpers/registered-workflows.js";

function assertWholeReceipt(receipt: RunEvidenceReceipt, expectedSha256: string): void {
  const digest = createHash("sha256").update(canonicalJsonStringify(receipt)).digest("hex");
  assert.equal(digest, expectedSha256, "canonical receipt bytes changed");
}

function withFixedConfig(run: RunRecord, result: RunResultRecord | undefined) {
  assert.ok(result, "the settled fixture must have a result");
  return {
    run: { ...run, envelope: { ...run.envelope, configFingerprint: CONFIG_FINGERPRINT } },
    result: { ...result, configFingerprint: CONFIG_FINGERPRINT },
  };
}

it("pins the whole receipt for a verified write", () => {
  const { receipt } = deriveRunEvidenceReceipt({
    descriptor: separationsKualiFinalizationDescriptor,
    ...kualiReceiptEvidence(),
  });

  assert.equal(receipt.actions.find(action => action.kind === "commit")?.writeState, "verified");
  assertWholeReceipt(receipt, "b32fb885776eac65baa522653d18bd6a2000df271dac3c11291ac4ae445a1d45");
});

it("pins the whole receipt for an operator-approved gate", () => {
  const { run, result, checkpoints, gateResults } = identityGateReceiptEvidence();
  const { receipt } = deriveRunEvidenceReceipt({
    descriptor: separationsIdentityCheckDescriptor, run, result, checkpoints, gateResults,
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
      ...withFixedConfig(run, result),
      checkpoints,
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
      ...withFixedConfig(seeded.run, database.authority.runResults.get(EXIT_RUN_ID)),
      checkpoints: seeded.checkpoints,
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
    assert.equal(run.envelope.runId, uuidOf(900));
    assert.equal(run.envelope.traceId, "pl-100000-0384");
    assert.equal(run.envelope.dryRun, true);
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    const { failureId } = run.lifecycle;
    assert.ok(failureId);
    const { receipt } = deriveRunEvidenceReceipt({
      descriptor: personLookupDescriptor,
      ...withFixedConfig(run, world.database.authority.runResults.get(run.envelope.runId)),
      failure: world.database.authority.failures.get(failureId),
      checkpoints: [],
    });

    assert.deepEqual(receipt.failure, { state: "present", value: failureId });
    assertWholeReceipt(receipt, "9758660a9d858870be0480b0c241b18395fe55d2bca58086055a9af6382f0d88");
    assert.equal(world.create(3).envelope.runId, uuidOf(901));
  } finally {
    await world.dispose();
  }
});

it("pins the whole receipt when a declared obligation finds a mismatch", () => {
  const evidence = kualiReceiptEvidence();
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
