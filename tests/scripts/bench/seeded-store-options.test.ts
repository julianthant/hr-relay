import { expect, it } from "vitest";
import { SeededStoreSizeSchema, seededProfile, seededSizeFromOptions } from "../../../scripts/bench/seeded-store-options.js";

it("defaults to the Development copy's 913 runs", () => {
  expect(SeededStoreSizeSchema.parse({})).toEqual({ runs: 913, pausedRuns: 20, timelineEntries: 14, notifications: 100 });
});

it("reads stated sizes from the command line options", () => {
  expect(seededSizeFromOptions({ seeded: true, "seed-runs": "40", "seed-paused": "4", "seed-timeline": "9", "seed-notifications": "7" }))
    .toEqual({ runs: 40, pausedRuns: 4, timelineEntries: 9, notifications: 7 });
});

it.each([
  [{ runs: 3, pausedRuns: 4 }, "seeded-store-paused-exceeds-runs"],
  [{ runs: 0 }, "too_small"],
  [{ timelineEntries: 1 }, "too_small"],
  [{ extra: 1 }, "unrecognized_keys"],
])("refuses the size %j", (size, reason) => {
  expect(() => SeededStoreSizeSchema.parse(size)).toThrow(reason);
});

it.each([
  [[], { seeded: true }, "development"],
  [["development"], { seeded: true }, "development"],
])("selects the Development profile for %j", (positionals, values, profile) => {
  expect(seededProfile(positionals, values)).toBe(profile);
});

it.each([
  [["staging"], { seeded: true }, "seeded-store-profile-refused"],
  [["development", "extra"], { seeded: true }, "seeded-store-profile-refused"],
  [[], {}, "seeded-store-mode-required"],
  [[], { seeded: true, g4: true }, "seeded-store-g2-only"],
  [[], { seeded: true, "g4-backend": "A" }, "seeded-store-g2-only"],
])("refuses seeded mode for %j %j", (positionals, values, reason) => {
  expect(() => seededProfile(positionals, values)).toThrow(reason);
});
