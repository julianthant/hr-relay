import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { it, vi } from "vitest";
import { QueueWorkerAuthority } from "../../../../../src/backend/runs/projections/run-queue-projection/projection-worker-authority.js";
import { declareProjectionWorker, makeWorld, type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";

function depsOf(world: DashboardWorld) {
  return { reader: world.runReader, authority: world.authority, descriptors: { resolve: () => undefined } };
}

it.each([
  { baseline: undefined, lists: true },
  { baseline: "eager", lists: true },
  { baseline: "on-use", lists: false },
] as const)("lists live runs at construction for the $baseline baseline: $lists", async ({ baseline, lists }) => {
  const world = await makeWorld();
  try {
    const listing = vi.spyOn(world.runReader, "list");
    assert.ok(new QueueWorkerAuthority(depsOf(world), baseline));
    assert.equal(listing.mock.calls.length > 0, lists);
  } finally { await world.dispose(); }
});

it("captures an on-use baseline before its first decision and then reports worker changes as eager capture does", async () => {
  const world = await makeWorld();
  try {
    const eager = new QueueWorkerAuthority(depsOf(world));
    const listing = vi.spyOn(world.runReader, "list");
    const onUse = new QueueWorkerAuthority(depsOf(world), "on-use");
    assert.equal(listing.mock.calls.length, 0);

    assert.equal(onUse.changed(), false);
    assert.ok(listing.mock.calls.length > 0);
    assert.equal(eager.changed(), false);

    declareProjectionWorker(world.authority, "worker-1", 0);
    assert.equal(onUse.changed(), true);
    assert.equal(eager.changed(), true);
    assert.equal(onUse.changed(), false);
    assert.equal(eager.changed(), false);
  } finally { await world.dispose(); }
});

it("passes the on-use worker baseline only from the Run Detail read lane", () => {
  const root = new URL("../../../../../src/", import.meta.url);
  const passing = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(path => path.endsWith(".ts") && readFileSync(new URL(path, root), "utf8").includes("workerBaseline: \"on-use\""));
  assert.deepEqual(passing, ["backend/app/composition/dashboard/run-detail.ts"]);
});
