import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { activityMedian, activityOutcomeClass } from "../../../src/rules/activity/activity-stats.js";

describe("Activity durations", () => {
  it.each([-1, 30.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an invalid measurement outside the median (%s)",
    (invalid) => {
      assert.throws(() => activityMedian([10, 20, invalid]), /activity-median-invalid/u);
    },
  );

  it("counts zero and uses the lower middle duration without reordering the input", () => {
    const samples = Object.freeze([40, 0, 30, 10]);
    assert.deepEqual(activityMedian(samples), { measuredRuns: 4, medianMs: { state: "present", value: 10 } });
  });

  it("leaves the median absent when there are no measurements", () => {
    const result = activityMedian([]);
    assert.equal(result.measuredRuns, 0);
    assert.equal(result.medianMs.state, "absent");
  });
});

describe("Activity outcomes", () => {
  it.each([
    ["done", "terminal", "done"],
    ["failed", "terminal", "failed"],
    ["interrupted", "terminal", "attention"],
    ["partial", "terminal", "attention"],
    ["awaiting-approval", "parked", "attention"],
    ["blocked", "parked", "attention"],
    ["blocked", "terminal", "attention"],
    ["blocked", "queued", undefined],
    ["queued", "queued", undefined],
    ["running", "running", undefined],
    ["cancelling", "cancelling", undefined],
    ["cancelled", "terminal", undefined],
  ] as const)("classifies %s while %s", (status, lifecycle, expected) => {
    assert.equal(activityOutcomeClass(status, lifecycle), expected);
  });
});
