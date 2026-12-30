import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { PayRuleReadSchema, PayRuleTargetSchema, ReviewedPayRuleSchema } from "../../../src/models/ui/new-kronos-pay-rule.js";
import { NewKronosSavePayRule } from "../../../src/models/systems/new-kronos/save-pay-rule.js";
import { payRuleKey } from "../../../src/models/systems/new-kronos/match-pay-rule.js";
import { payRuleHistoryDigest, payRuleVerdict } from "../../../src/rules/kronos/pay-rule-verdict.js";
import { deriveIdempotencyKeyDigest } from "../../../src/rules/write-safety/write-safety.js";

const election = PayRuleTargetSchema.parse({ emplId: "10000001", currentPayRule: "SX-8-CT-30", newPayRule: "SX-8-OT-30", effectiveDate: "2026-07-01" });
const previous = { code: election.currentPayRule, effectiveDate: "2025-07-01" };
const target = { ...election, historyDigest: payRuleHistoryDigest(election, [previous]) };
const saved = { code: target.newPayRule, effectiveDate: target.effectiveDate };
const read = { assignment: { start: "2024-01-01", end: "2026-07-01" }, emplId: target.emplId, observedAt: "2026-08-03T18:00:00.000Z", rows: [previous] };

describe("New Kronos pay rule proof", () => {
  it("binds absence to the employee and campaign when the current code agrees", () => {
    const result = payRuleVerdict(target, PayRuleReadSchema.parse(read));
    assert.equal(result.state, "absent");
    assert.equal(result.evidence.idempotencyKeyDigest, deriveIdempotencyKeyDigest("new-kronos", payRuleKey(target)));
    assert.equal(payRuleKey(target), payRuleKey({ ...target, currentPayRule: target.newPayRule, newPayRule: target.currentPayRule }));
  });

  it("proves a saved rule only on the exact employee and effective date", () => {
    const result = payRuleVerdict(target, PayRuleReadSchema.parse({ ...read, rows: [previous, saved] }));
    assert.equal(result.state, "present");
    assert.deepEqual(result.proof, { kind: "new-kronos-pay-rule", emplId: target.emplId, effectiveDate: target.effectiveDate,
      payRule: target.newPayRule, source: "people-reload", presentAtReview: false });
  });

  it.each([
    { assignment: { start: "2024-01-01", end: "2026-06-30" } },
    { assignment: { start: "2026-07-02", end: "2027-01-01" } },
    { emplId: "10000002", rows: [saved] },
    { rows: [{ ...previous, code: "SX-8-CT-60" }] },
    { rows: [{ ...previous, effectiveDate: target.effectiveDate }] },
    { rows: [previous, { ...saved, effectiveDate: "2026-08-01" }] },
    { rows: [previous, previous] },
  ])("refuses stale, conflicting and wrong-person results %o", override => {
    assert.equal(payRuleVerdict(target, PayRuleReadSchema.parse({ ...read, ...override })).state, "unknown");
  });

  it.each(["absent", "present"] as const)("accepts a unique latest assignment among earlier rows (%s)", state => {
    const earlier = { code: target.newPayRule, effectiveDate: "2024-07-01" };
    const rows = state === "present" ? [saved, earlier, previous] : [earlier, previous];
    const reviewed = { ...target, historyDigest: payRuleHistoryDigest(target, [previous, earlier]) };
    assert.equal(payRuleVerdict(reviewed, PayRuleReadSchema.parse({ ...read, rows })).state, state);
  });

  it.each([
    { rows: [saved] },
    { rows: [saved, { ...previous, code: "SX-8-CT-60" }] },
    { rows: [saved, previous, previous] },
    { rows: [saved, previous, { ...saved, effectiveDate: "2026-08-01" }] },
    { rows: [previous, { ...previous, effectiveDate: "2024-07-01" }, { ...previous, effectiveDate: "2024-07-01" }] },
  ])("refuses incomplete or ambiguous dated history %o", ({ rows }) => {
    assert.equal(payRuleVerdict(target, PayRuleReadSchema.parse({ ...read, rows })).state, "unknown");
  });

  it("keeps duplicate entries ambiguous even with matching codes", () => {
    const result = payRuleVerdict(target, PayRuleReadSchema.parse({ ...read, rows: [saved, saved] }));
    assert.equal(result.state, "ambiguous");
    assert.equal(new Set(result.evidence).size, 2);
  });

  it("requires independent history evidence and refuses a vanished pre-existing entry", () => {
    assert.equal(ReviewedPayRuleSchema.safeParse(election).success, false);
    const rows = [saved, previous];
    const reviewed = { ...target, historyDigest: payRuleHistoryDigest(target, rows) };
    assert.equal(payRuleVerdict(reviewed, PayRuleReadSchema.parse({ ...read, rows })).state, "present");
    assert.equal(payRuleVerdict(reviewed, PayRuleReadSchema.parse(read)).state, "unknown");
  });

  it("requires the elected row in both reads for reuse but accepts its addition after Save", () => {
    const current = PayRuleReadSchema.parse({ ...read, rows: [previous, saved] });
    const added = payRuleVerdict(target, current);
    assert.equal(added.state, "present");
    const policy = NewKronosSavePayRule.writeSafety.currentPresence;
    assert.ok(policy);
    assert.equal(policy.matches(added.proof, added.proof), false);
    const reviewed = { ...target, historyDigest: payRuleHistoryDigest(target, [saved, previous]) };
    const existing = payRuleVerdict(reviewed, current);
    assert.equal(existing.state, "present");
    assert.equal(policy.matches(added.proof, existing.proof), true);
    assert.equal(payRuleVerdict(reviewed, PayRuleReadSchema.parse(read)).state, "unknown");
  });

  it("rejects empty or malformed reads", () => {
    assert.throws(() => PayRuleReadSchema.parse({ ...read, assignment: undefined }));
    assert.throws(() => PayRuleReadSchema.parse({ ...read, rows: [] }));
    assert.throws(() => PayRuleReadSchema.parse({ ...read, rows: [{ code: "", effectiveDate: "2026-07-01" }] }));
    assert.throws(() => PayRuleReadSchema.parse({ ...read, rows: [{ code: "SX-8-OT-30", effectiveDate: "2026-06-31" }] }));
  });
});
