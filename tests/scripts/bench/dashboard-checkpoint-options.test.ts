import { expect, it } from "vitest";
import { ZodError } from "zod";
import { checkpointCounts, checkpointDataMode, checkpointMode } from "../../../scripts/bench/dashboard-checkpoint-options.js";

const BASE = "a".repeat(40), HEAD = "b".repeat(40);
const DEFAULT_SIZE = { runs: 913, pausedRuns: 2, timelineEntries: 14, notifications: 100, mix: "development" } as const;

it.each([
  [["development"], {}, { kind: "copy", profile: "development" }],
  [["staging"], {}, { kind: "copy", profile: "staging" }],
  [[], { seeded: true }, { kind: "seeded", size: DEFAULT_SIZE }],
  [["development"], { seeded: true, "seed-runs": "4565", "seed-paused": "5" }, { kind: "seeded", size: { ...DEFAULT_SIZE, runs: 4565, pausedRuns: 5 } }],
  [[], { seeded: true, base: BASE, head: HEAD, "seed-runs": "18260", "seed-paused": "25" },
    { kind: "compare", base: BASE, head: HEAD, size: { ...DEFAULT_SIZE, runs: 18260, pausedRuns: 25 } }],
])("reads %j %j as its data mode", (positionals, values, mode) => {
  expect(checkpointMode(positionals, values)).toEqual(mode);
});

it.each([
  [["staging"], { seeded: true }, "seeded-store-profile-refused"],
  [["development", "staging"], { seeded: true }, "seeded-store-profile-refused"],
  [["development"], { base: BASE, head: HEAD }, "checkpoint-compare-seeded-required"],
  [[], { head: HEAD }, "checkpoint-compare-seeded-required"],
  [[], { seeded: true, "seeded-workspace": "/tmp/relay-bench-seeded-abcdef" }, "checkpoint-seeded-workspace-refused"],
  [[], { seeded: true, base: BASE }, "checkpoint-compare-sha-required"],
  [[], { seeded: true, base: BASE.slice(0, 12), head: HEAD }, "checkpoint-compare-sha-invalid"],
  [[], { seeded: true, base: BASE, head: BASE }, "checkpoint-compare-same-sha"],
  [[], { seeded: true, "seed-runs": "5", "seed-paused": "6" }, "seeded-store-paused-exceeds-runs"],
  [["staging"], { "seed-runs": "913" }, "checkpoint-seed-option-requires-seeded"],
  [["development"], { "seed-paused": "5" }, "checkpoint-seed-option-requires-seeded"],
  [["development"], { "seed-timeline": "14" }, "checkpoint-seed-option-requires-seeded"],
  [["development"], { "seed-notifications": "100" }, "checkpoint-seed-option-requires-seeded"],
  [["development"], { "seed-mix": "unfinished" }, "checkpoint-seed-option-requires-seeded"],
  [["development"], { "seeded-workspace": "/tmp/relay-bench-seeded-abcdef" }, "checkpoint-seed-option-requires-seeded"],
])("refuses %j %j with %s", (positionals, values, reason) => {
  expect(() => checkpointMode(positionals, values)).toThrow(reason);
});

it("refuses a copy run without a profile", () => {
  expect(() => checkpointMode([], {})).toThrow(ZodError);
});

it("reads the launch and warm pass counts within their bounds", () => {
  expect(checkpointCounts({ runs: "7", warm: "2" })).toEqual({ runs: 7, warmReads: 2 });
  expect(() => checkpointCounts({ runs: "21", warm: "2" })).toThrow("too_big");
  expect(() => checkpointCounts({ runs: "5", warm: "0" })).toThrow("too_small");
});

it.each([
  [{ kind: "copy", profile: "staging" } as const, "staging clone"],
  [{ kind: "seeded", size: { ...DEFAULT_SIZE, runs: 4565, pausedRuns: 25 } } as const, "seeded store, 4565 runs, 25 paused, development mix"],
  [{ kind: "seeded", size: { ...DEFAULT_SIZE, mix: "unfinished" } } as const, "seeded store, 913 runs, 2 paused, unfinished mix"],
])("names the data mode of %j", (mode, label) => {
  expect(checkpointDataMode(mode)).toBe(label);
});
