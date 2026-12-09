import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CHECKPOINT_LANE_PROFILE, checkpointProbeMode, createStallSampler, laneProfileFile } from "../../../scripts/bench/dashboard-checkpoint-serve.js";

const created: string[] = [];
const directory = (prefix: string) => {
  const path = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  created.push(path);
  return path;
};
afterEach(() => {
  for (const path of created.splice(0)) rmSync(path, { recursive: true, force: true });
});

it("records only wake-ups later than the threshold", () => {
  const sampler = createStallSampler(10, 50);
  sampler.sample(1000, 5000);
  sampler.sample(1010, 5010);
  sampler.sample(1070, 5070);
  sampler.sample(1141, 5141);
  expect(sampler.stalls).toEqual([{ atEpochMs: 5141, ms: 61 }]);
});

it.each([["relay-checkpoint-timed-", "timed"], ["relay-checkpoint-profiled-", "profiled"]] as const)(
  "reads the %s probe mode from a private directory", (prefix, mode) => {
    expect(checkpointProbeMode(directory(prefix))).toBe(mode);
  });

it("refuses a probe directory that is shared or unnamed", () => {
  const shared = directory("relay-checkpoint-timed-");
  chmodSync(shared, 0o755);
  expect(() => checkpointProbeMode(shared)).toThrow("checkpoint-probe-path-refused");
  expect(() => checkpointProbeMode(directory("relay-other-"))).toThrow("checkpoint-probe-path-refused");
  expect(() => checkpointProbeMode(join(directory("relay-checkpoint-timed-"), "nested"))).toThrow("checkpoint-probe-path-refused");
});

it("names a profile file for a read lane worker only", () => {
  const file = laneProfileFile("[worker 2] relay-dashboard-read-navigation", "2");
  expect(file).toBe("lane-navigation-2.cpuprofile");
  expect(CHECKPOINT_LANE_PROFILE.test(file ?? "")).toBe(true);
  expect(laneProfileFile("[worker 3] relay-log-writer", "3")).toBeUndefined();
  expect(laneProfileFile("[worker 4] relay-dashboard-read-search", "../4")).toBeUndefined();
});
