import assert from "node:assert/strict";
import { it } from "vitest";
import { customDatesProblem, shiftDay } from "../../../../src/dashboard/surfaces/shared/date-range-choice-model.js";

it.each([
  ["a full range", { from: "2026-09-01", to: "2026-09-26" }, undefined],
  ["a short year", { from: "26-09-01", to: "2026-09-26" }, "Enter a four-digit year."],
  ["a start after today", { from: "2026-09-27", to: "2026-09-28" }, "Start is after today."],
  ["an end after today", { from: "2026-09-01", to: "2026-09-27" }, "End is after today."],
  ["text that is no date", { from: "later", to: "earlier" }, "Choose both dates."],
  ["a missing end", { from: "2026-09-01", to: "" }, "Choose both dates."],
])("answers %s", (_, dates, expected) => {
  assert.equal(customDatesProblem(dates, "2026-09-26"), expected);
});

it("moves a day across a month", () => {
  assert.equal(shiftDay("2026-09-01", -1), "2026-08-31");
});
