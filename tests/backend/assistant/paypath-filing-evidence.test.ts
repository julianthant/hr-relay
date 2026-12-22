import assert from "node:assert/strict";
import { it } from "vitest";
import { PayPathFilingTarget, readPayPathFiling } from "../../../src/backend/assistant/paypath-filing-evidence.js";
import { workStudyProofExample } from "../../../src/models/systems/ucpath/match-paypath-work-study.js";
import { payPathFilingFixture } from "../../support/fixtures/paypath-filing-evidence.js";

const unknown = { source: "relay-paypath-filing", liveVerification: "unknown", state: "unknown", reason: "no-exact-recorded-filing" };

function evidence(state: "saved" | "already-filed" = "saved") {
  const fixture = payPathFilingFixture(state);
  return { ...fixture, repositories: {
    runResults: { get(id: string) { assert.equal(id, fixture.run.envelope.runId); return fixture.retained; } },
    writeIntents: { findByPermanentKey(system: unknown, key: unknown) {
      assert.equal(system, "ucpath");
      assert.equal(key, fixture.key);
      return fixture.intent;
    } },
  } };
}

it("reads one retained Relay commit for the exact employee, position and run", () => {
  const { repositories, run, target } = evidence();
  assert.deepEqual(readPayPathFiling(repositories, run, target), {
    source: "relay-paypath-filing", liveVerification: "unknown", state: "recorded-filing", effectiveDate: "08/03/2026",
  });
});

it.each(["T002209631", "T1234567"])("leaves exact transaction %s unverified even with a retained local filing", transactionNumber => {
  const { repositories, run, target } = evidence();
  assert.deepEqual(readPayPathFiling(repositories, run, PayPathFilingTarget.parse({ ...target, transactionNumber })),
    { ...unknown, reason: "transaction-number-unverified" });
});

it("refuses a P-number as a PayPath transaction number", () => {
  const { target } = evidence();
  assert.equal(PayPathFilingTarget.safeParse({ ...target, transactionNumber: "P002209631" }).success, false);
});

it("gives missing or wrong-attempt commits no filing authority", () => {
  const { repositories, run, target, intent } = evidence();
  for (const retained of [undefined, { ...intent, runAttempt: run.envelope.attempt + 1 }]) {
    assert.deepEqual(readPayPathFiling({ ...repositories, writeIntents: { findByPermanentKey: () => retained } }, run, target), unknown);
  }
});

it("returns unknown when the retained result and local commit identify conflicting receipt candidates", () => {
  const { repositories, run, target, intent } = evidence();
  assert.equal(intent.status, "committed");
  const conflict = { ...intent, completionProof: { ...intent.completionProof,
    value: { ...workStudyProofExample, transactionId: "T1234567" } } };
  assert.deepEqual(readPayPathFiling({ ...repositories, writeIntents: { findByPermanentKey: () => conflict } }, run, target), unknown);
});

it("refuses a missing or stale terminal result", () => {
  const { repositories, run, target, retained } = evidence();
  for (const result of [undefined, { ...retained, attempt: retained.attempt + 1 }]) {
    assert.throws(() => readPayPathFiling({ ...repositories, runResults: { get: () => result } }, run, target), /ASSISTANT_READ_UNAVAILABLE/u);
  }
});

it("does not attribute already-filed or broad Smart HR evidence to the selected position", () => {
  const { repositories, run, target } = evidence("already-filed");
  assert.deepEqual(readPayPathFiling(repositories, run, target), unknown);
});

it("returns unknown for a different employee or position before reading the write intent", () => {
  const { repositories, run, target } = evidence();
  const guarded = { ...repositories, writeIntents: { findByPermanentKey: () => assert.fail("unexpected write intent lookup") } };
  for (const wrong of [{ positionNumber: "40012346" }, { emplId: "10000002" }]) {
    assert.deepEqual(readPayPathFiling(guarded, run, PayPathFilingTarget.parse({ ...target, ...wrong })), unknown);
  }
});

it("rejects a rehearsal or a Smart HR lookup run as a PayPath filing source", () => {
  const { repositories, run, target } = evidence();
  for (const envelope of [{ ...run.envelope, dryRun: true }, { ...run.envelope, workflow: "ucpath-transaction-lookup" }]) {
    assert.throws(() => readPayPathFiling(repositories, { ...run, envelope }, target), /ASSISTANT_READ_UNAVAILABLE/u);
  }
});
