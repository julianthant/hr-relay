import { createUcpathPendingRowFixtures } from "../../support/helpers/ucpath-pending-row-fixtures.js";

import assert from "node:assert/strict";
import { describe,it } from "vitest";

import {
UcpathSsSmartHrSettlementDiagnosticSchema, UcpathTransactionScanSchema, UcpathTerminationFilingPresenceProofSchema,
UcpathTerminationProofSchema, ucpathPendingTransactionIdList, UcpathPendingTransactionIdListSchema,
isUcpathTerminationAction,
isUcpathTerminationInProgress,
} from "../../../src/models/ui/ucpath-smart-hr-termination.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";

const EID = EidSchema.parse("10203262");
const NAME = "Droli Clauldoa";
const EFFDT = "06/11/2026";

const { row } = createUcpathPendingRowFixtures(EID, NAME, EFFDT);

describe("ucpath termination verdicts", () => {

  it("matches BOTH live action vocabularies, and nothing else", () => {
    for (const accepted of ["TER", "ter", " TER ", "Terminatn", "Termination", "terminat"]) {
      assert.equal(isUcpathTerminationAction(accepted), true, accepted);
    }
    for (const rejected of ["HIR", "(blank)", "", "XFR", "REH", "TERM_OTHER", "INTERNAL"]) {
      assert.equal(isUcpathTerminationAction(rejected), false, rejected);
    }
  });

  it("never sweeps a SETTLED termination", () => {
    assert.equal(isUcpathTerminationInProgress(row({ action: "HIR", approvalStatus: "Pending" })), false);
    for (const status of ["Pending", "Pushed Back"] as const) {
      assert.equal(isUcpathTerminationInProgress(row({ approvalStatus: status })), true, status);
    }
    for (const status of ["Approved", "Denied", "Error", "Manually Processed"] as const) {
      assert.equal(isUcpathTerminationInProgress(row({ approvalStatus: status })), false, status);
    }
  });
});

it("closes settlement diagnostics over redacted facts", () => {
  const captured = { state: "captured", banner: "other", oldRowCount: 0, route: "ss-smart-hr-search",
    iframeCount: 1, errorRegionCount: 0, searchVisible: true, searchEnabled: false };
  assert.deepEqual(UcpathSsSmartHrSettlementDiagnosticSchema.parse(captured), captured);
  for (const change of [{ banner: "page text" }, { route: "/employee" }, { employee: NAME }, { oldRowCount: -1 }]) {
    assert.throws(() => UcpathSsSmartHrSettlementDiagnosticSchema.parse({ ...captured, ...change }));
  }
});

it("preserves the grid before detail records arrive", () => {
  const rows = [row(), row({ transactionId: "T002209632" })];
  const scan = { state: "read", emplId: EID, rows, scannedRowCount: 2, observedAt: "2026-08-01T18:00:00.000Z" };
  assert.deepEqual(UcpathTransactionScanSchema.parse(scan), scan);
  assert.throws(() => UcpathTransactionScanSchema.parse({ ...scan, rows: undefined }));
});

it("distinguishes fresh filing presence from a receipt", () => {
  const proof = { kind: "ucpath-termination-filing-presence", transactionId: row().transactionId, emplId: EID,
    effectiveDate: EFFDT, approvalStatus: "Pending", displayedName: NAME, observedAt: "2026-08-01T18:00:00.000Z",
    source: "ss-smart-hr-detail-read", receiptDisposition: "operator-asserted", authority: "kuali-finalization-precondition" };
  assert.deepEqual(UcpathTerminationFilingPresenceProofSchema.parse(proof), proof);
  assert.throws(() => UcpathTerminationProofSchema.parse(proof));
  assert.throws(() => UcpathTerminationFilingPresenceProofSchema.parse({ ...proof, observedAt: undefined }));
});

it("encodes ordered transaction ids and the empty set", () => {
  assert.equal(ucpathPendingTransactionIdList([]), "none");
  assert.equal(ucpathPendingTransactionIdList([row(), row({ transactionId: "T002209632" })]), "T002209631,T002209632");
  for (const bad of ["", "NONE", "T123", "T123456,", "T123456, T123457"]) assert.throws(() => UcpathPendingTransactionIdListSchema.parse(bad));
});
