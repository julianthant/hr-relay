import { createUcpathPendingRowFixtures } from "../../../support/helpers/ucpath-pending-row-fixtures.js";

import assert from "node:assert/strict";
import { describe,it } from "vitest";
import {
  UcpathDeletePendingTerminations,
  ucpathPendingSweepIdempotencyKey,
  ucpathPendingTransactionSetDigest,
  ucpathPersonSweepIdempotencyKey,
} from "../../../../src/models/systems/ucpath/delete-pending-terminations.js";

import { EidSchema, IsoInstantSchema } from "../../../../src/rules/identity/ids.js";

const EID = EidSchema.parse("10203262");
const NAME = "Droli Clauldoa";
const OBSERVED_AT = IsoInstantSchema.parse("2026-08-14T02:00:00.000Z");
const EFFDT = "06/11/2026";

const { row } = createUcpathPendingRowFixtures(EID, NAME, EFFDT);

const EMPTY_SET = {
  kind: "ucpath-pending-termination-set" as const,
  emplId: EID,
  eligible: [],
  protected: [],
  observedAt: OBSERVED_AT,
  source: "ss-smart-hr-detail-read" as const,
};
const SWEEP_TARGET = { emplId: EID, expectedName: NAME, observedSet: EMPTY_SET };

describe("ucpath termination verdicts", () => {
  const { completion, proofEffect } = UcpathDeletePendingTerminations.writeSafety;
  assert.ok(proofEffect);
  const protectedRow = row({ transactionId: "T002197996", approvalStatus: "Approved" });
  const onlyProtected = { ...SWEEP_TARGET, observedSet: { ...EMPTY_SET, protected: [protectedRow] } };
  const pending = { ...onlyProtected, observedSet: { ...onlyProtected.observedSet, eligible: [row()] } };
  const proof = completion.proofSchema.parse({ ...UcpathDeletePendingTerminations.example.cleared, emplId: EID,
    protectedTransactionIds: protectedRow.transactionId, setDigest: ucpathPendingTransactionSetDigest(onlyProtected.observedSet) });

  it("distinguishes a matching no-write observation from a matching completed sweep", () => {
    assert.equal(proofEffect(onlyProtected, proof), "no-write");
    assert.equal(proofEffect(pending, completion.proofSchema.parse({ ...proof,
      setDigest: ucpathPendingTransactionSetDigest(pending.observedSet), selectedTransactionIds: row().transactionId })), "possible-write");
  });

  it.each([
    { field: "different employee", changed: { emplId: "10000000" } },
    { field: "different set digest", changed: { setDigest: "f".repeat(64) } },
    { field: "missing protected row", changed: { protectedTransactionIds: "none" } },
    { field: "different protected row", changed: { protectedTransactionIds: "T002209999" } },
    { field: "different selected row", changed: { selectedTransactionIds: "T002209999" } },
  ])("refuses the otherwise valid proof with $field", ({ changed }) => {
    assert.equal(proofEffect(onlyProtected, completion.proofSchema.parse({ ...proof, ...changed })), "mismatch");
  });

  it("refuses a none observation even with the requested digest when the set has eligible rows", () => {
    const wrong = completion.proofSchema.parse({ ...proof, setDigest: ucpathPendingTransactionSetDigest(pending.observedSet) });
    assert.equal(proofEffect(pending, wrong), "mismatch");
  });

  it("keeps the person-only sweep key retired on the live exact-set contract", () => {
    const key = `ucpath:pending-terminations-clear|${EID}`;
    const { launch, writeSafety } = UcpathDeletePendingTerminations;
    assert.deepEqual(launch, { state: "live" });
    assert.equal(writeSafety.idempotency.key(SWEEP_TARGET), ucpathPendingSweepIdempotencyKey(SWEEP_TARGET));
    assert.notEqual(writeSafety.idempotency.key(SWEEP_TARGET), key);
    assert.deepEqual(writeSafety.idempotency.retiredKeys?.map(rule => rule.key(SWEEP_TARGET)), [key]);
    assert.equal(ucpathPersonSweepIdempotencyKey(SWEEP_TARGET), key);
    assert.equal(ucpathPersonSweepIdempotencyKey({
      ...SWEEP_TARGET,
      expectedName: "Changed Fixture Name",
      observedSet: { ...EMPTY_SET, eligible: [row()] },
    }), key);

    const otherEid = EidSchema.parse("10000000");
    assert.equal(ucpathPersonSweepIdempotencyKey({
      ...SWEEP_TARGET,
      emplId: otherEid,
      observedSet: { ...EMPTY_SET, emplId: otherEid },
    }), `ucpath:pending-terminations-clear|${otherEid}`);
  });

  it("keys a pending sweep by its exact machine-observed transaction set", () => {
    const first = {
      ...SWEEP_TARGET,
      observedSet: {
        kind: "ucpath-pending-termination-set" as const,
        emplId: EID,
        eligible: [row({ transactionId: "T002209631" })],
        protected: [row({ transactionId: "T002197996", approvalStatus: "Approved" })],
        observedAt: OBSERVED_AT,
        source: "ss-smart-hr-detail-read" as const,
      },
    };
    const second = {
      ...first,
      observedSet: {
        ...first.observedSet,
        eligible: [row({ transactionId: "T002209999" })],
      },
    };

    assert.notEqual(
      ucpathPendingSweepIdempotencyKey(first),
      ucpathPendingSweepIdempotencyKey(second),
      "two pending transaction sets for one EID must never share one permanent write key",
    );
  });

  it("uses the same key for the same canonical set observed at another time", () => {
    const observedSet = {
      ...EMPTY_SET,
      eligible: [row()],
      protected: [row({ transactionId: "T002197996", approvalStatus: "Approved" })],
    };
    const first = { ...SWEEP_TARGET, observedSet };
    const second = {
      ...SWEEP_TARGET,
      observedSet: { ...observedSet, observedAt: IsoInstantSchema.parse("2026-08-14T03:00:00.000Z") },
    };
    assert.equal(ucpathPendingSweepIdempotencyKey(first), ucpathPendingSweepIdempotencyKey(second));
  });
});
