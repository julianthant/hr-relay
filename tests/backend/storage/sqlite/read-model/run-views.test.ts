import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { READ_LANE_PROTOCOL } from "../../../../../src/backend/storage/sqlite/read-lane-admission.js";
import { UUID_1, UUID_2 } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { runViewSource } from "../../../../support/helpers/backend/run-view-source.js";

afterEach(() => { vi.resetModules(); });

async function pendingView() {
  vi.resetModules();
  const { registerRunView, retainRunView } = await import("../../../../../src/backend/storage/sqlite/read-model/run-views.js");
  type Factory = Awaited<ReturnType<Parameters<typeof registerRunView>[0]>>;
  const pending = Promise.withResolvers<Factory>();
  const load = vi.fn(() => pending.promise);
  const schedule = vi.fn();
  const { database } = runViewSource([]);
  registerRunView(load);
  const runs = retainRunView({ native: database, history: database, start: {
    protocol: READ_LANE_PROTOCOL, lane: "model", path: "fixture.db", stateRoot: "fixture",
    binding: { installationId: UUID_1, profileId: UUID_2 }, identity: { device: 1, inode: 2 }, cursorOffset: 0, checkpoint: false,
  } }, schedule);
  const view = runs.view;
  if (!view?.withSnapshot || !view.updateFacts) throw new Error("missing registered run view");
  const publish = vi.fn(() => true);
  const open = () => view.withSnapshot?.(publish, new Set(), new Set(["run-detail:fixture"]));
  expect(view.withSnapshot(() => true, new Set(["notifications"]), new Set())).toBe(true);
  expect(load).not.toHaveBeenCalled();
  view.updateFacts("first");
  expect(open()).toBe(false);
  view.updateFacts("latest");
  expect(view.withSnapshot(publish, new Set(["run-panel:fixture"]), new Set())).toBe(false);
  expect(load).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
  expect(schedule).not.toHaveBeenCalled();
  return { runs, pending, schedule, publish, open, load };
}

it("resumes a pending run once with the latest facts and closes retained readers", async () => {
  const { runs, pending, schedule, publish, open, load } = await pendingView();
  const facts: string[] = [], closed: string[] = [];
  pending.resolve(context => {
    for (const name of ["timeline", "logs"]) {
      context.retain({ inTransaction: () => false, close() { closed.push(name); } });
    }
    return { highWaterMark: () => 17, updateFacts(value) { facts.push(value); }, render: () => facts.at(-1) };
  });
  await nextTurn();
  expect(schedule).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
  expect(open()).toBe(true);
  expect(facts).toEqual(["latest"]);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(runs.view?.highWaterMark()).toBe(17);
  expect(load).toHaveBeenCalledTimes(1);
  expect(closed).toEqual([]);
  runs.close();
  expect(closed).toEqual(["logs", "timeline"]);
});

it("surfaces a rejected run loader without publishing or scheduling another load", async () => {
  const { runs, pending, schedule, publish, open, load } = await pendingView();
  const cause = new Error("fixture import failed");
  pending.reject(cause);
  await nextTurn();
  expect(schedule).toHaveBeenCalledTimes(1);
  expect(open).toThrow(expect.objectContaining({ message: "dashboard-run-view-load-failed", cause }));
  expect(open).toThrow("dashboard-run-view-load-failed");
  await nextTurn();
  expect(schedule).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
  expect(runs.view?.highWaterMark()).toBeUndefined();
  runs.close();
});
