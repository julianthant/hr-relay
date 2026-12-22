import assert from "node:assert/strict";
import { it, vi } from "vitest";

vi.mock("../../../src/models/trust/gate-decisions.js", () => {
  throw new Error("Gate outcomes must not load declared workflow arms");
});
vi.mock("../../../src/models/trust/gate-decision-entries.js", () => {
  throw new Error("Gate outcomes must not load declared workflow arms");
});

it("validates gate outcomes without loading declared workflow arms", async () => {
  const { GateDecisionOutcomeSchema } = await import("../../../src/models/trust/gate-decision-outcome.js");
  assert.equal(GateDecisionOutcomeSchema.parse("taken"), "taken");
  assert.equal(GateDecisionOutcomeSchema.parse("not-taken"), "not-taken");
  assert.equal(GateDecisionOutcomeSchema.parse("blocked"), "blocked");
  assert.equal(GateDecisionOutcomeSchema.parse("approved"), "approved");
  assert.equal(GateDecisionOutcomeSchema.parse("rejected"), "rejected");
  assert.equal(GateDecisionOutcomeSchema.safeParse("continue").success, false);
});
