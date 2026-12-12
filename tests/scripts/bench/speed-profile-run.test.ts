import { expect, it, vi } from "vitest";
import { speedOptions } from "../../../scripts/bench/speed-profile-report.js";
import { measureSpeed } from "../../../scripts/bench/speed-profile-run.js";

const targets = vi.hoisted(() => vi.fn(() => { throw new Error("checkpoint-review-run-missing"); }));
vi.mock("../../../scripts/bench/dashboard-checkpoint-targets.js", () => ({ readCheckpointTargets: targets }));
vi.mock("../../../scripts/bench/profile-clone.js", () => ({
  withBenchProfileClone: (_profile: string, use: (workspace: string, retain: () => void,
    prepared: { stateRoot: string; activeProfileId: string }) => Promise<unknown>, observe?: () => void) => {
    observe?.();
    return use("copy", vi.fn(), { stateRoot: "empty", activeProfileId: "signed-in" });
  },
}));
vi.mock("../../../scripts/bench/speed-profile-store.js", () => ({
  observeUpgrade: (record: (stages: never[], pending: boolean) => void) => () => record([], false),
  settingsSamples: () => Array<number>(20).fill(1),
}));

it.each(["upgrade-admission", "settings-build"])("runs %s without any screen history", async metric => {
  const result = await measureSpeed(speedOptions(["--only", metric]), new AbortController().signal);
  expect(result.rows).toMatchObject([{ metric, samples: metric === "settings-build" ? 20 : 0,
    verdict: metric === "settings-build" ? "PASS" : "unmeasured (no pending upgrade)" }]);
  expect(targets).not.toHaveBeenCalled();
});
