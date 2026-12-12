import { expect, it } from "vitest";
import { firstDayProbe } from "../../../scripts/bench/speed-profile-backend.js";

it("times only the first day stream and ignores later resumed streams without a snapshot", async () => {
  const probe = firstDayProbe();
  const first = probe.request(10);
  expect(probe.request(11)).toBeUndefined();
  first?.({ type: "snapshot", monthCountsPending: true }, 32);
  let released = false;
  const navigation = probe.completed.then(() => { released = true; });
  await Promise.resolve();
  expect(released).toBe(false);
  expect(probe.sample()).toBeUndefined();
  first?.({ type: "change", monthCountResult: { state: "available" } }, 80);
  await navigation;
  expect(released).toBe(true);
  expect(probe.sample()).toBe(22);
  expect(probe.request(90)).toBeUndefined();
});

it("refuses month counts before the first snapshot", () => {
  const first = firstDayProbe().request(10);
  expect(() => first?.({ type: "change", monthCountResult: { state: "available" } }, 15)).toThrow("speed-profile-month-counts-order");
});

it("requires the first snapshot to defer month counts", () => {
  const first = firstDayProbe().request(10);
  expect(() => first?.({ type: "snapshot" }, 20)).toThrow("speed-profile-month-counts-not-deferred");
});
