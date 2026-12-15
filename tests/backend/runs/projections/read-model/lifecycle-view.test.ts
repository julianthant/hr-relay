import { expect, it } from "vitest";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { readLifecycleView } from "../../../../../src/backend/runs/projections/read-model/lifecycle-view.js";

it("waits through a rebuild and ignores the previous generation at the same sequence", async () => {
  const host = createReadModel(() => {});
  const publish = (busy: boolean) => host.publish({ state: "live", seq: 5, acknowledged: 0, removed: [],
    views: [{ key: "lifecycle", pinned: false, body: JSON.stringify({ runtimeGeneration: 1, admission: "open",
      pause: "running", busy, quitHeld: false, quitReady: true, runs: [] }) }] });
  publish(false);
  host.publish({ state: "rebuilding" });
  const reading = readLifecycleView(host.readModel, 5, AbortSignal.timeout(5_000));
  await Promise.resolve();
  publish(true);
  await expect(reading).resolves.toMatchObject({ seq: 5, facts: { busy: true } });
});

it("fails with the catalogued model error if the deadline expires during rebuilding", async () => {
  const host = createReadModel(() => {});
  const deadline = new AbortController();
  const reading = readLifecycleView(host.readModel, 8, deadline.signal);
  deadline.abort();
  await expect(reading).rejects.toMatchObject({ name: "DashboardReadModelError", code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
});

function largeLifecycleHost() {
  const host = createReadModel(() => {});
  const run = { runId: "a1000000-0000-4000-8000-000000000002", expectedVersion: 1, workflow: "person-lookup",
    parkedWrite: false, resumeUnavailable: false, pauseRefused: false };
  const publish = (runs: unknown[]) => host.publish({ state: "live", seq: 8, acknowledged: 0, removed: [],
    views: [{ key: "lifecycle", pinned: false, body: JSON.stringify({ runtimeGeneration: 1, admission: "open",
      pause: "running", busy: runs.length > 0, quitHeld: false, quitReady: true, runs }) }] });
  const runs = Array.from({ length: 4096 }, (_, index) => ({ ...run, expectedVersion: index + 1 }));
  publish(runs);
  return { host, publish, runs };
}

it("discards partially validated runs when a rebuild replaces the same sequence between batches", async () => {
  const { host, publish } = largeLifecycleHost();
  const reading = readLifecycleView(host.readModel, 8, AbortSignal.timeout(5_000));
  setImmediate(() => {
    host.publish({ state: "rebuilding" });
    publish([]);
  });
  await expect(reading).resolves.toMatchObject({ seq: 8, facts: { busy: false, runs: [] } });
});

it("preserves the model refusal and cause when a deadline interrupts validation", async () => {
  const { host } = largeLifecycleHost();
  const deadline = new AbortController();
  const reading = readLifecycleView(host.readModel, 8, deadline.signal);
  const reason = new Error("deadline");
  setImmediate(() => deadline.abort(reason));
  await expect(reading).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE", cause: reason });
});

it("validates the final partial batch and preserves run order", async () => {
  const { host, publish, runs } = largeLifecycleHost();
  const signal = AbortSignal.timeout(5_000);
  publish(runs.slice(1));
  const { facts } = await readLifecycleView(host.readModel, 8, signal, () => false);
  expect(facts.runs).toEqual(runs.slice(1));
  expect(facts.targets.map(target => target.expectedVersion)).toEqual(runs.slice(1).map(run => run.expectedVersion));
  expect(facts.targets.at(-1)?.pauseUnavailable).toBe(true);
  expect(facts.quitUnavailable).toBe(true);
  publish([...runs, { ...runs[0], unexpected: true }]);
  await expect(readLifecycleView(host.readModel, 8, signal)).rejects.toMatchObject({ name: "ZodError" });
});
