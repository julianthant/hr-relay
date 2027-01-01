import { expect, it } from "vitest";
import { requireOperatorTerminal, speedOptions, speedReport, speedRow, speedTargets } from "../../../scripts/bench/speed-profile-report.js";

it.each([
  ["linux", undefined, true, "speed-profile-macos-required"],
  ["darwin", "true", true, "speed-profile-operator-required"],
  ["darwin", undefined, undefined, "speed-profile-operator-required"],
] as const)("refuses a speed profile on %s with CI=%s and terminal=%s", (platform, ci, interactive, reason) => {
  expect(() => requireOperatorTerminal(platform, ci, interactive)).toThrow(reason);
});

it("allows an interactive Mac operator outside CI", () => {
  expect(() => requireOperatorTerminal("darwin", undefined, true)).not.toThrow();
});

it("defaults to the bundle and a private Development clone", () => {
  expect(speedOptions([])).toMatchObject({ packaged: false, mode: { kind: "copy", profile: "development" } });
  expect(speedOptions(["--packaged", "--seeded", "--only", "restart", "--only", "quit"])).toMatchObject({
    packaged: true, mode: { kind: "seeded" }, metrics: ["restart", "quit"],
  });
});

it.each([["--only", "unknown"], ["--only"], ["staging"], ["--seed-runs", "1"]])("refuses invalid option %s", (...args) => {
  expect(() => speedOptions(args)).toThrow();
});

it("keeps the complete sourced catalog including separate quit and restart limits", () => {
  expect(Object.keys(speedTargets)).toEqual(["app-ready", "backend-ready", "warm-start", "restart", "upgrade-admission",
    "click", "first-read", "warm-read", "day-snapshot", "entry-evaluation", "authority-open", "list-turn", "settings-build",
    "backend-stall", "browser-stall", "idle-stall", "idle-cpu", "rss-ready", "rss-added", "log-delivery", "log-publication", "quit"]);
  for (const target of Object.values(speedTargets)) expect(target.source).toBeTruthy();
});

it.each([
  ["restart", 3000, "FAIL"], ["restart", 2999, "PASS"], ["quit", 10000, "PASS"], ["idle-cpu", 2, "FAIL"],
  ["settings-build", 5, "PASS"], ["settings-build", 0, "FAIL"], ["backend-stall", 50, "PASS"], ["browser-stall", 51, "FAIL"],
] as const)("evaluates %s at %s", (metric, sample, verdict) => {
  expect(speedRow(metric, [sample]).verdict).toBe(verdict);
});

it.each([{ values: undefined }, { values: [] }])("fails absent idle measurements without reporting a mean for %j", ({ values }) => {
  const row = speedRow("idle-cpu", values);
  expect(row).toMatchObject({ samples: 0, verdict: "FAIL" });
  expect(row.observed).toBeUndefined();
});

it("uses nearest rank p95, preserves missing evidence and prints load, commit and samples", () => {
  const samples = [...Array<number>(19).fill(100), 500];
  const row = speedRow("click", samples);
  expect(row).toMatchObject({ p50: 100, p95: 100, verdict: "PASS", samples: 20 });
  expect(speedRow("list-turn", samples).verdict).toBe("FAIL");
  expect(speedRow("quit", []).verdict).toBe("FAIL");
  expect(speedRow("upgrade-admission", []).verdict).toBe("FAIL");
  expect(speedRow("upgrade-admission", [], undefined, true).verdict).toBe("unmeasured (no pending upgrade)");
  const text = speedReport({ commit: "abcdef", mode: speedOptions(["--seeded", "--seed-mix", "unfinished"]).mode, load: { cpus: 4, oneMinute: { start: 1, peak: 2 }, fiveMinute: { start: 3, peak: 4 } }, rows: [row] });
  expect(text).toContain("Dashboard speed at abcdef, seeded store, 913 runs, 2 paused, unfinished mix");
  expect(text).toContain("1.00 at start and 2.00 at peak");
  expect(text).toContain("click | p95 ≤ 100 ms | 100.00 | 100.00 | 20 | PASS");
});
