import { createUcpathPendingRowFixtures } from "../../../support/helpers/ucpath-pending-row-fixtures.js";

import assert from "node:assert/strict";
import { describe,it } from "vitest";
import {
  UcpathDeletePendingTerminations,
  ucpathPendingSweepIdempotencyKey,
  ucpathPersonSweepIdempotencyKey,
} from "../../../../src/models/systems/ucpath/delete-pending-terminations.js";

import { EidSchema,IsoInstantSchema } from "../../../../src/rules/identity/ids.js";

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
  it.each([["none", true], ["T002209631", false], ["T002209631,T002209999", false]])("clearing %s needs no write: %s", (selectedTransactionIds, expected) => {
    const { completion } = UcpathDeletePendingTerminations.writeSafety;
    const proof = completion.proofSchema.parse({ ...UcpathDeletePendingTerminations.example.cleared, selectedTransactionIds });
    assert.ok(completion.noWriteNeeded);
    assert.equal(completion.noWriteNeeded(proof), expected);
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
