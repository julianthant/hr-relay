import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  REVIEWED_UNVERIFIABLE_BY_PAGE_POLICY,
  defineReviewedUnverifiableByPagePolicy,
  WriteSafetyRuntimeSchema,
} from "../../../src/models/task/write-safety.js";
import { TaskIdSchema } from "../../../src/rules/identity/ids.js";
import { WriteFixtureCommit } from "../../support/fixtures/write-sequencer-contracts.js";

describe("sealed task contracts", () => {
  it("accepts only an explicit prohibition when declaring a one-time write", () => {
    const { writeSafety } = WriteFixtureCommit;
    const policy = (repeat: unknown) => ({ ...writeSafety, idempotency: { ...writeSafety.idempotency, repeat } });
    assert.equal(WriteSafetyRuntimeSchema.safeParse(writeSafety).success, true);
    assert.equal(WriteSafetyRuntimeSchema.safeParse(policy("forbidden")).success, true);
    assert.equal(WriteSafetyRuntimeSchema.safeParse(policy("allowed")).success, false);
    assert.equal(WriteSafetyRuntimeSchema.safeParse(policy(false)).success, false);
  });

  it("requires one-time writes when matching retained proofs", () => {
    const { writeSafety } = WriteFixtureCommit;
    const policy = { ...writeSafety, matchesRetainedProof: () => true };
    assert.equal(WriteSafetyRuntimeSchema.safeParse(policy).success, false);
    assert.equal(WriteSafetyRuntimeSchema.safeParse({ ...policy, idempotency: { ...policy.idempotency, repeat: "forbidden" } }).success, true);
  });

  it("recursively freezes reviewed unverifiable-by-page policy entries", () => {
    const policy = defineReviewedUnverifiableByPagePolicy({
      schemaVersion: 1,
      contracts: [{
        taskId: TaskIdSchema.parse("onbase/upload-document"),
        reason: "the reviewed page cannot expose a durable receipt",
      }],
    });
    assert.equal(Object.isFrozen(policy), true);
    assert.equal(Object.isFrozen(policy.contracts), true);
    assert.equal(Object.isFrozen(policy.contracts[0]), true);
    assert.equal(Reflect.set(policy.contracts[0], "reason", "mutated"), false);
    assert.equal(policy.contracts[0]?.reason, "the reviewed page cannot expose a durable receipt");
    assert.equal(Object.isFrozen(REVIEWED_UNVERIFIABLE_BY_PAGE_POLICY), true);
    assert.equal(Object.isFrozen(REVIEWED_UNVERIFIABLE_BY_PAGE_POLICY.contracts), true);
    assert.deepEqual(REVIEWED_UNVERIFIABLE_BY_PAGE_POLICY.contracts.map(entry => entry.taskId), ["servicenow/submit-inquiry"]);
  });
});
