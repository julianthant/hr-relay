import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { customDatesProblem, datesLabel, shiftDay } from "../../../../src/dashboard/surfaces/shared/date-range-choice-model.js";

it.each([
  ["a full range", { from: "2026-09-01", to: "2026-09-26" }, undefined],
  ["a short year", { from: "26-09-01", to: "2026-09-26" }, "Enter a four-digit year"],
  ["a start after today", { from: "2026-09-27", to: "2026-09-28" }, "Start is after today"],
  ["an end after today", { from: "2026-09-01", to: "2026-09-27" }, "End is after today"],
  ["text that is no date", { from: "later", to: "earlier" }, "Choose both dates"],
  ["a missing end", { from: "2026-09-01", to: "" }, "Choose both dates"],
])("answers %s", (_, dates, expected) => {
  assert.equal(customDatesProblem(dates, "2026-09-26"), expected);
});

it("moves a day across a month", () => {
  assert.equal(shiftDay("2026-09-01", -1), "2026-08-31");
});

it.each([
  [{ from: "2026-12-21", to: "2026-12-21" }, "Dec 21"],
  [{ from: "2026-12-15", to: "2026-12-21" }, "Dec 15 – Dec 21"],
  [{ from: "2025-12-20", to: "2025-12-20" }, "Dec 20, 2025"],
  [{ from: "2025-12-20", to: "2026-01-04" }, "Dec 20, 2025 – Jan 4, 2026"],
])("names the custom range %j compactly, with years only outside this year", (shown, label) => {
  expect(datesLabel({ value: "Custom date", shown, range: { max: "2026-12-21" } })).toBe(label);
});

it("names a shortcut instead of its dates", () => {
  expect(datesLabel({ value: "Today", shown: { from: "2026-12-21", to: "2026-12-21" }, range: { max: "2026-12-21" } })).toBe("Today");
});
