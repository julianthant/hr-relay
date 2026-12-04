import assert from "node:assert/strict";
import { it } from "vitest";
import {
  deriveRunEvidenceReceipt,
  ensureRunEvidenceReceipt,
  type EvidenceReceiptStore,
} from "../../../../src/backend/runs/provenance/evidence-receipt.js";
import { RunEvidenceReceiptSchema } from "../../../../src/models/trust/evidence.js";
import { deriveEvidenceEntryId } from "../../../../src/models/trust/evidence-identity.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { createCapabilityWiringTestWorld } from "../../../support/helpers/backend/capability-wiring-world.js";
import { trustWorld } from "../../../support/helpers/backend/trust-authority-fixture.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

it("retains the issued receipt bytes across descriptor drift and rejects an extra warning", async () => {
  const fixture = await trustWorld();
  try {
    const run = fixture.fail(fixture.create(1), 2);
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.failureId !== undefined);
    const { runId, workflow, itemId } = run.envelope;
    const authority = fixture.database.authority;
    const result = authority.runResults.get(runId);
    const failure = authority.failures.get(run.lifecycle.failureId);
    assert.ok(result && failure);

    const checkpoints = authority.runCheckpoints.listByItem(workflow, itemId);
    const gateResults = authority.gateResults.listByRun(runId);
    const issued = deriveRunEvidenceReceipt({
      descriptor: personLookupDescriptor, run, result, failure, checkpoints, gateResults,
    }).receipt;
    const warning = issued.warnings.find(row => row.code === "INPUT_INVALID");
    assert.ok(warning);
    const stored = fixture.receipts.ensureReceipt(runId);
    const bytes = canonicalJsonStringify(stored);
    assert.equal(bytes, canonicalJsonStringify(issued));

    const store: EvidenceReceiptStore = {
      getRun: () => run,
      getResult: () => result,
      getFailure: () => failure,
      listCheckpointsByRun: () => checkpoints,
      listWritesByRun: () => [],
      listGateResultsByRun: () => gateResults,
      findReceiptByRun: () => authority.evidenceReceipts.findByRun(runId),
      insertReceipt: candidate => authority.evidenceReceipts.insert(candidate),
    };
    const wiring = createCapabilityWiringTestWorld();
    const revised = wiring.fixtureDescriptor(workflow, personLookupDescriptor.code, wiring.providersOnlyContract);
    assert.notEqual(revised.contractFingerprint, issued.descriptorFingerprint);
    const historical = ensureRunEvidenceReceipt(store, revised, runId);
    assert.equal(historical.state, "existing");
    assert.equal(canonicalJsonStringify(historical.receipt), bytes);

    const forged = RunEvidenceReceiptSchema.parse({
      ...stored,
      warnings: [...stored.warnings, {
        ...warning, id: deriveEvidenceEntryId(stored.receiptId, "warning", "unrecorded"),
        summary: "An additional input validation failed.",
      }],
    });
    assert.throws(
      () => ensureRunEvidenceReceipt({
        ...store,
        findReceiptByRun: () => forged,
        insertReceipt: () => assert.fail("a refused receipt cannot reach the immutable insert"),
      }, revised, runId),
      /receipt-warning-conflict/u,
    );
    assert.equal(canonicalJsonStringify(store.findReceiptByRun(runId)), bytes);
  } finally {
    await fixture.dispose();
  }
});
