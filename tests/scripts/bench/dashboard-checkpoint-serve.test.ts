import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  awaitCheckpointFinisher, CHECKPOINT_FINISHER_FILE, CHECKPOINT_LANE_PROFILE, checkpointFinisherLaunch, checkpointLockPort, checkpointProbeMode, createStallSampler,
  laneProfileFile, writeCheckpointLockPort,
} from "../../../scripts/bench/dashboard-checkpoint-serve.js";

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

it("launches the finisher through the checkpoint entry and profiles it only on the profiled launch", () => {
  const profiled = directory("relay-checkpoint-profiled-"), timed = directory("relay-checkpoint-timed-");
  const launch = checkpointFinisherLaunch(profiled, { RELAY_RUNTIME_PROFILE: "development" });
  expect(launch.prefixArgs.slice(0, 5)).toEqual(["--cpu-prof", "--cpu-prof-dir", profiled, "--cpu-prof-name", "finisher.cpuprofile"]);
  expect(launch.prefixArgs.at(-2)).toMatch(/scripts\/bench\/dashboard-checkpoint-finish\.ts$/u);
  expect(launch.prefixArgs.at(-1)).toBe(profiled);
  expect(checkpointFinisherLaunch(timed, {}).prefixArgs.slice(0, 2)).toEqual(["--import", "tsx"]);
});

it("shares one lifetime lock port between a launch and its finisher through the probe directory", () => {
  const timed = directory("relay-checkpoint-timed-");
  writeCheckpointLockPort(timed, 41_234);
  expect(checkpointLockPort(timed)).toBe(41_234);
  expect(() => { writeCheckpointLockPort(timed, 41_235); }).toThrow(/EEXIST/u);
  expect(() => { writeCheckpointLockPort(directory("relay-checkpoint-timed-"), 0); }).toThrow();
  expect(() => checkpointLockPort(directory("relay-other-"))).toThrow("checkpoint-probe-path-refused");
});

const finished = (code: number) => {
  const path = directory("relay-checkpoint-timed-");
  writeFileSync(join(path, CHECKPOINT_FINISHER_FILE), JSON.stringify({ pid: 2 ** 22 + 1, endEpochMs: 40_000, code }));
  return path;
};

it("returns the finisher's record once it has exited with its backup no longer pending", async () => {
  await expect(awaitCheckpointFinisher(finished(0), () => false, AbortSignal.timeout(5_000)))
    .resolves.toEqual({ pid: 2 ** 22 + 1, endEpochMs: 40_000, code: 0 });
});

it.each([
  ["a failed exit", 1, false, "checkpoint-finisher-failed"],
  ["a backup still pending", 0, true, "checkpoint-finisher-backup-pending"],
] as const)("refuses a finisher with %s", async (_case, code, pending, refusal) => {
  await expect(awaitCheckpointFinisher(finished(code), () => pending, AbortSignal.timeout(5_000))).rejects.toThrow(refusal);
});
