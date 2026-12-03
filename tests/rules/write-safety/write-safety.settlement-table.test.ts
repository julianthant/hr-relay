import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { z } from "zod";
import { manualClock } from "../../../src/rules/time/clock.js";
import {
  evaluateNegativeSettlement,
  type RecoveryProbeVerdictSchema,
} from "../../../src/rules/write-safety/negative-settlement.js";
import {
  deriveIdempotencyKeyDigest,
  deriveWriteBindingProofDigest,
} from "../../../src/rules/write-safety/write-safety.js";
import {
  ABSENCE_1,
  ABSENCE_2,
  HASH_A,
  HASH_B,
  LATER,
  LATEST,
  NOW,
  SUBJECT_PROOF,
  UUID_1,
  UUID_2,
} from "../../support/fixtures/phase1c-contract-fixtures.js";

type Verdict = z.input<typeof RecoveryProbeVerdictSchema>;
type VerdictState = Verdict["state"];

const VERDICTS = {
  absent: { state: "absent", evidence: ABSENCE_1 },
  present: {
    state: "present",
    proof: { proofSchemaHash: HASH_A, proofFingerprint: HASH_B, evidenceRef: `observation:${UUID_1}` },
  },
  ambiguous: {
    state: "ambiguous",
    matches: 2,
    observedAt: ABSENCE_1.observedAt,
    queryDigest: ABSENCE_1.queryDigest,
    evidence: [`observation:${UUID_1}`, `observation:${UUID_2}`],
  },
  unknown: { state: "unknown", reason: "probe timed out", observedAt: ABSENCE_1.observedAt },
} satisfies Record<VerdictState, Verdict>;

const SECOND_VERDICTS = { ...VERDICTS, absent: { state: "absent", evidence: ABSENCE_2 } } satisfies Record<VerdictState, Verdict>;

const OPERATOR_ONLY = { kind: "operator-only", reason: "target has no authoritative negative read" };
const STABILIZED = {
  kind: "stabilized",
  minSinceFenceMs: 60_000,
  consistentReads: 2,
  minBetweenReadsMs: 60_000,
  requireSameSourceState: true,
};

const WAIT_FOR_TWO = { state: "wait", notBefore: LATER, observationsNeeded: 2 };
const WAIT_FOR_ONE = { state: "wait", notBefore: LATEST, observationsNeeded: 1 };
const SAFE_TO_RETRY = { state: "safe-to-retry", evidence: [ABSENCE_1, ABSENCE_2] };
const PRESENT = {
  state: "parked",
  code: "present",
  reason: "the recovery probe found a present transaction; negative settlement cannot authorize retry",
};
const AMBIGUOUS = { state: "parked", code: "ambiguous", reason: "the recovery probe found 2 matches" };
const UNKNOWN = { state: "parked", code: "unknown", reason: "probe timed out" };

const SINGLE_DECISIONS = {
  absent: WAIT_FOR_ONE,
  present: PRESENT,
  ambiguous: AMBIGUOUS,
  unknown: UNKNOWN,
} satisfies Record<VerdictState, object>;

const PAIR_DECISIONS = {
  absent: { absent: SAFE_TO_RETRY, present: PRESENT, ambiguous: AMBIGUOUS, unknown: UNKNOWN },
  present: { absent: PRESENT, present: PRESENT, ambiguous: PRESENT, unknown: PRESENT },
  ambiguous: { absent: AMBIGUOUS, present: AMBIGUOUS, ambiguous: AMBIGUOUS, unknown: AMBIGUOUS },
  unknown: { absent: UNKNOWN, present: UNKNOWN, ambiguous: UNKNOWN, unknown: UNKNOWN },
} satisfies Record<VerdictState, Record<VerdictState, object>>;

function assertSettlements(verdicts: Verdict[], stabilizedDecision: object, decidedAt: string): void {
  const clock = manualClock(new Date(decidedAt));
  const identity = { writeIntentId: UUID_1, generation: 2 };
  const input = {
    ...identity,
    idempotencyKeyDigest: ABSENCE_1.idempotencyKeyDigest,
    authoritativeSource: ABSENCE_1.source,
    authoritativeSourceState: ABSENCE_1.sourceState,
    queryDigest: ABSENCE_1.queryDigest,
    fencedAt: NOW,
    verdicts,
  };
  const decision = { ...identity, decidedAt };
  assert.deepEqual(evaluateNegativeSettlement({ ...input, policy: OPERATOR_ONLY }, clock), {
    ...decision, state: "parked", code: "operator-only", reason: "target has no authoritative negative read",
  }, "operator-only policy");
  assert.deepEqual(evaluateNegativeSettlement({ ...input, policy: STABILIZED }, clock), {
    ...decision, ...stabilizedDecision,
  }, "stabilized policy");
}

describe("negative settlement decisions by policy and probe verdicts", () => {
  it("decides with no probe verdict", () => {
    assertSettlements([], WAIT_FOR_TWO, NOW);
  });

  describe.each(Object.values(VERDICTS))("first verdict is $state", (first) => {
    it("decides from a single probe verdict", () => {
      assertSettlements([first], SINGLE_DECISIONS[first.state], LATER);
    });

    it.each(Object.values(SECOND_VERDICTS))("decides when followed by $state", (second) => {
      assertSettlements([first, second], PAIR_DECISIONS[first.state][second.state], LATEST);
    });
  });
});

describe("write safety digest vectors", () => {
  it("pins the permanent idempotency key digest", () => {
    assert.equal(deriveIdempotencyKeyDigest("ucpath", "fixture:write"),
      "33bceffa93bf6dcba60d8c957ab10ad779746261cdaa03dcf7294b4196c04957");
  });

  it("pins the write binding proof digest", () => {
    assert.equal(deriveWriteBindingProofDigest(SUBJECT_PROOF),
      "33f1ba4b5a07e2247072e26000ebc39bb6256f3e493f9278c3c9328d67cb6a4b");
  });
});
