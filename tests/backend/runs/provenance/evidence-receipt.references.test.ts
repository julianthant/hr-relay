import assert from "node:assert/strict";
import { it } from "vitest";
import { assertEvidenceRefsResolve, deriveRunEvidenceReceipt } from "../../../../src/backend/runs/provenance/evidence-receipt.js";
import { kualiReceiptEvidence } from "../../../support/fixtures/kuali-receipt-fixture.js";
import { separationsKualiFinalizationDescriptor } from "../../../support/helpers/registered-workflows.js";

it("rejects a receipt whose decisions cite actions missing from that receipt", () => {
  const { run, result, checkpoints, writes } = kualiReceiptEvidence();
  const { receipt } = deriveRunEvidenceReceipt({
    descriptor: separationsKualiFinalizationDescriptor, run, result, checkpoints, writes,
  });
  assert.throws(() => assertEvidenceRefsResolve({ ...receipt, actions: [] }),
    /cites evidence rows it does not carry: .*decision .* → observation:/);
});
