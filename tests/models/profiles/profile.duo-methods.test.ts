import assert from "node:assert/strict";
import { it } from "vitest";
import { assertProvedDuoMethods, DuoReenrolOperationSchema, SignUpDuoAttemptSchema } from "../../../src/models/profiles/profile.js";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const OTHER_ACCOUNT = "22222222-2222-4222-8222-222222222222";
const AT = "2026-11-03T08:00:00.000Z";
const EXPIRES_AT = "2026-11-03T08:10:00.000Z";

function provedAttempt(accountId: string, generation: number) {
  const attemptId = "33333333-3333-4333-8333-333333333333";
  return SignUpDuoAttemptSchema.parse({
    attemptId, generation, method: "key", expiresAt: EXPIRES_AT, state: "complete",
    scope: { armId: attemptId, contextId: "a".repeat(32), tabId: 1, accountId,
      origin: "https://synthetic.duosecurity.com", rpId: "duosecurity.com", armedAt: AT, expiresAt: EXPIRES_AT },
    ceremony: { credentialId: "synthetic-credential", requestId: "synthetic-request" },
    operatorConfirmedAt: AT, providerClosedAt: AT,
  });
}

it("accepts only the current generation's security key under the draft account", () => {
  const draft = { accountId: ACCOUNT, generation: 2 };
  assert.doesNotThrow(() => assertProvedDuoMethods({ ...draft, attempts: [provedAttempt(ACCOUNT, 2)] }));
  for (const attempt of [provedAttempt(ACCOUNT, 1), provedAttempt(OTHER_ACCOUNT, 2)]) {
    assert.throws(() => assertProvedDuoMethods({ ...draft, attempts: [attempt] }), /profile-onboarding-incomplete/u);
  }
});

it("refuses a Duo re-enrolment commit from another account or beside an abort", () => {
  const operation = { schemaVersion: 1, kind: "duo-reenrol", operationId: "44444444-4444-4444-8444-444444444444",
    profileId: "55555555-5555-4555-8555-555555555555", createdAt: AT,
    draft: { accountId: ACCOUNT, generation: 1, attempts: [] } };
  const commit = { commitId: "66666666-6666-4666-8666-666666666666", accountId: ACCOUNT, duoRevision: 1,
    stagedIds: ["staged"], retireIds: ["active"], mac: "a".repeat(64) };
  const abort = { abortedAt: AT };
  for (const settled of [{ commit }, { abort }]) {
    assert.equal(DuoReenrolOperationSchema.safeParse({ ...operation, ...settled }).success, true);
  }
  for (const refused of [{ commit, abort }, { commit: { ...commit, accountId: OTHER_ACCOUNT } }]) {
    assert.equal(DuoReenrolOperationSchema.safeParse({ ...operation, ...refused }).success, false);
  }
});
