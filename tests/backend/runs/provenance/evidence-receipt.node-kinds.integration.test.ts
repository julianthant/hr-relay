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
import type { RunEvidenceReceipt } from "../../../../src/models/trust/evidence.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { SeparationsKualiFinalizationCanonicalInput } from "../../../../src/workflows/separations/steps/kuali-finalization/step.js";
import {
  EXIT_RUN_ID,
  identityGateReceiptEvidence,
  kualiReceiptEvidence,
  seedPersonLookupExitRun,
} from "../../../support/fixtures/receipt-run-fixtures.js";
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
  // Hash the canonical receipt so every field and the order of every lane are pinned.
  const digest = createHash("sha256").update(canonicalJsonStringify(receipt)).digest("hex");
  assert.equal(digest, expectedSha256, "canonical receipt bytes changed");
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
    const { receipt } = deriveRunEvidenceReceipt({
      descriptor: personLookupDescriptor,
      ...await omissions.omittedStepFixture(),
    });

    const assertion = receipt.verification.find(row => row.obligation === `node.${omissions.ASSERTED_NODE}`);
    assert.equal(assertion?.verdict, "present");
    assertWholeReceipt(receipt, "4de4ff99c2df87c934bae0ab36b8d5328fe21d2ae04d4fc11e879225c898a43a");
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
      ...seeded,
      result: database.authority.runResults.get(EXIT_RUN_ID),
    });

    const reused = receipt.reuse.find(row => row.kind === "checkpoint");
    assert.equal(reused?.ageMs, 272_000);
    assertWholeReceipt(receipt, "cb36861968d223e20d99e1c1d8b3eabc4b36dc5cbc28402ab3edce7284bad009");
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
    const { receipt } = deriveRunEvidenceReceipt({
      descriptor: personLookupDescriptor,
      run,
      result: world.database.authority.runResults.get(run.envelope.runId),
      failure: world.database.authority.failures.get(failureId),
      checkpoints: [],
    });

    assert.deepEqual(receipt.failure, { state: "present", value: failureId });
    assertWholeReceipt(receipt, "e65cf88b6f5ad08de948ec6645424d0cbc6ea02d16aaf78848153ca5fa7d4785");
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
