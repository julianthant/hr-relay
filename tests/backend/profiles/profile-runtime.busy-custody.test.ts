import assert from "node:assert/strict";
import { it } from "vitest";
import { composeProfileActivity, type ProfileCommandActivity } from "../../../src/backend/profiles/profile-runtime.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { WriteIntentRecordSchema } from "../../../src/rules/write-safety/write-safety.js";
import { deriveWriteAuthorityReason } from "../../../src/rules/write-safety/write-authority-reason.js";
import { WRITE_INTENT_ATTEMPTING } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../support/fixtures/phase1f-run-fixtures.js";

type Input = Parameters<typeof composeProfileActivity>[0];
const PROFILE_ID = "10000000-0000-4000-8000-000000000001";
const empty = { reservations: [], slots: [], leases: [], browsers: [], controls: [], runs: [], writeIntents: [], duoLeases: [], exclusiveSessionLeases: [], pendingArtifacts: [] };

function activity(facts: Partial<typeof empty> & Record<string, unknown>, commands: ProfileCommandActivity[] = []) {
  const custody = { ...empty, ...facts };
  return composeProfileActivity({
    commandActivities: new Set(commands),
    admission: { profileBinding: { profileId: PROFILE_ID }, assertLive() {} } as unknown as Input["admission"],
    database: { custody: { readProfileResourceCustody: () => custody }, hasWorkerNonBirth: () => false } as unknown as Input["database"],
    clock: manualClock(new Date("2026-11-07T21:56:00.000Z")),
    supervisor: { state: "not-constructed" },
    lifecycle: {} as Input["lifecycle"],
  });
}

it("names the same holds that keep the drain busy: a non-terminal run and a pending artifact", () => {
  const held = activity({ runs: [{ lifecycle: { state: "queued" } }], pendingArtifacts: [{}] } as unknown as Partial<typeof empty>);
  assert.equal(held.hasUnquiescedWork(PROFILE_ID), true);
  assert.equal(held.busyReason(PROFILE_ID), "busy-runs-1-artifacts-1");
  const artifactOnly = activity({ pendingArtifacts: [{}] } as unknown as Partial<typeof empty>);
  assert.equal(artifactOnly.hasUnquiescedWork(PROFILE_ID), true);
  assert.equal(artifactOnly.busyReason(PROFILE_ID), "busy-artifacts-1");
});

it("names an unquiesced command when it is the only hold, and an open exclusive session is not a hold", () => {
  const command: ProfileCommandActivity = { hasUnquiescedWork: () => true, requestCancellation() {}, awaitCancellation: () => Promise.resolve() };
  const held = activity({ exclusiveSessionLeases: [{ releasedAt: null }] } as unknown as Partial<typeof empty>, [command]);
  assert.equal(held.hasUnquiescedWork(PROFILE_ID), true);
  assert.equal(held.busyReason(PROFILE_ID), "busy-commands-1");
  const idle = activity({ exclusiveSessionLeases: [{ releasedAt: null }] } as unknown as Partial<typeof empty>);
  assert.equal(idle.hasUnquiescedWork(PROFILE_ID), false);
  assert.equal(idle.busyReason(PROFILE_ID), "busy-none");
});

it("counts a proved save for a deletion and a Duo change, but not for a sign-out", () => {
  const intent = WriteIntentRecordSchema.parse({ ...WRITE_INTENT_ATTEMPTING, status: "parked", parkedCode: "unknown", message: "Synthetic lost answer",
    authorityReason: deriveWriteAuthorityReason("post-click-verifier-unknown", "probe", "Synthetic lost answer") });
  assert.ok(intent.status === "parked");
  const { workflowId: workflow, itemId, runId, runAttempt, updatedAt: endedAt } = intent;
  const failureId = "20000000-0000-4000-8000-000000000002";
  const run = RunRecordSchema.parse({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope, workflow, itemId, runId, attempt: runAttempt },
    version: 2, claimGeneration: 1, updatedAt: endedAt, lifecycle: { state: "terminal", outcome: "failed", endedAt, failureId },
    completion: { schemaVersion: 1, kind: "failed", expectedVersion: 1, authorizedAt: endedAt, failureId, claim: { workerId: "worker-1", claimGeneration: 1 } } });
  const busyCounts = { runs: 0, writes: 1, duo: 0, artifacts: 0, children: 0, commands: 0 };
  const facts = { runs: [run], writeIntents: [intent] } as unknown as Partial<typeof empty>;

  const proved = activity({ ...facts, failedReadBackWriteAttempts: [intent.currentAttemptId] });
  assert.equal(proved.busyCounts(PROFILE_ID), undefined);
  assert.equal(proved.hasUnquiescedWork(PROFILE_ID), false);
  assert.deepEqual(proved.deletionBusyCounts(PROFILE_ID), busyCounts);
  assert.throws(() => { proved.assertDuoSwitchIdle(PROFILE_ID); }, { code: "PROFILE_DUO_REENROL_BUSY", busyCounts });

  const unproved = activity(facts);
  assert.deepEqual(unproved.busyCounts(PROFILE_ID), busyCounts);
  assert.equal(unproved.hasUnquiescedWork(PROFILE_ID), true);
});
