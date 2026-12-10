import { expect, it } from "vitest";
import { checkpointLaunchKinds, launchInOrder } from "../../../scripts/bench/dashboard-checkpoint-order.js";

it("lists the first-use launch, the timed launches, the relaunch and the profiled launch in that order", () => {
  expect(checkpointLaunchKinds(2)).toEqual(["first-use", "timed", "timed", "relaunch", "profiled"]);
});

it("starts no launch while the previous launch's finisher holds the lifetime lock", async () => {
  let lockHolder: string | undefined;
  const events: string[] = [];
  const walk = async (kind: string) => {
    if (lockHolder !== undefined) throw new Error(`RuntimeAlreadyRunningError: ${lockHolder} holds the lock before ${kind}`);
    events.push(`walk ${kind}`);
    lockHolder = `finisher of ${kind}`;
    return {
      finish: async () => {
        await Promise.resolve();
        events.push(`finish ${kind}`);
        lockHolder = undefined;
        return kind;
      },
    };
  };
  await expect(launchInOrder(["first-use", "timed", "relaunch", "profiled"], walk))
    .resolves.toEqual(["first-use", "timed", "relaunch", "profiled"]);
  expect(events).toEqual(["walk first-use", "finish first-use", "walk timed", "finish timed", "walk relaunch", "finish relaunch", "walk profiled", "finish profiled"]);
});

it("stops at the first launch that fails and starts no later launch", async () => {
  const started: string[] = [];
  const walk = async (kind: string) => {
    started.push(kind);
    return { finish: () => kind === "timed" ? Promise.reject(new Error("checkpoint-finisher-failed")) : Promise.resolve(kind) };
  };
  await expect(launchInOrder(["first-use", "timed", "relaunch"], walk)).rejects.toThrow("checkpoint-finisher-failed");
  expect(started).toEqual(["first-use", "timed"]);
});
