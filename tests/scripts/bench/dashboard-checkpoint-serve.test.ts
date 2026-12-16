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

it("counts a delayed first timer from backend ready", () => {
  const sampler = createStallSampler(10, 50, 1000);
  sampler.sample(1120, 5120);
  expect(sampler.stalls).toEqual([{ atEpochMs: 5120, ms: 110 }]);
});

it("records only wake-ups later than the threshold", () => {
  const sampler = createStallSampler(10, 50, 949);
  sampler.sample(1010, 5010);
  sampler.sample(1070, 5070);
  sampler.sample(1141, 5141);
  expect(sampler.stalls).toEqual([{ atEpochMs: 5010, ms: 51 }, { atEpochMs: 5141, ms: 61 }]);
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
  const bundle = { path: join(timed, "generation", "dashboard-checkpoint-serve.js"), bundled: true };
  const source = { path: join(timed, "scripts", "bench", "dashboard-checkpoint-serve.ts"), bundled: false };
  const environment = { RELAY_RUNTIME_PROFILE: "development" };
  const finisher = join(timed, "generation", "dashboard-checkpoint-finish.js");
  expect(checkpointFinisherLaunch(profiled, environment, bundle).prefixArgs).toEqual([
    "--cpu-prof", "--cpu-prof-dir", profiled, "--cpu-prof-name", "finisher.cpuprofile", finisher, profiled,
  ]);
  expect(checkpointFinisherLaunch(timed, environment, bundle).prefixArgs).toEqual([finisher, timed]);
  expect(checkpointFinisherLaunch(timed, environment, source).prefixArgs).toEqual([
    "--import", "tsx", join(timed, "scripts", "bench", "dashboard-checkpoint-finish.ts"), timed,
  ]);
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
