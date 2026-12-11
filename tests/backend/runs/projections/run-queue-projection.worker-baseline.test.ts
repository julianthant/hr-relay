import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { it, vi } from "vitest";
import { queryAssistantUsage } from "../../../../src/backend/assistant/usage-counts.js";
import { createRunQueueProjection } from "../../../../src/backend/runs/projections/run-queue-projection.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { APP_VERSION, DESCRIPTOR_SET_HASH, declareProjectionWorker, makeWorld, type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";

function projectionOf(world: DashboardWorld, workerBaseline?: "on-use" | "rebuild", changeKey?: () => number) {
  return createRunQueueProjection({
    assistantUsage: (from, to, generatedAt) => queryAssistantUsage(world.database, { from, to, generatedAt }),
    timeline: world.timeline,
    reader: world.runReader,
    stateRoot: world.stateRoot,
    clock: world.clock,
    appVersion: APP_VERSION,
    descriptorSetHash: DESCRIPTOR_SET_HASH,
    ledger: createTransactionHistory(world.database.authority),
    authority: changeKey === undefined ? world.authority : { ...world.authority, changeKey },
    descriptors: { resolve: () => undefined },
    ...(workerBaseline === undefined ? {} : { workerBaseline }),
  });
}

it.each([
  { baseline: undefined, lists: true },
  { baseline: "on-use", lists: false },
  { baseline: "rebuild", lists: false },
] as const)("lists live runs at construction for the $baseline worker baseline: $lists", async ({ baseline, lists }) => {
  const world = await makeWorld();
  try {
    const listing = vi.spyOn(world.runReader, "list");
    projectionOf(world, baseline);
    assert.equal(listing.mock.calls.length > 0, lists);
  } finally { await world.dispose(); }
});

it("captures an on-use worker baseline at its first decision and then reports worker changes as eager capture does", async () => {
  const world = await makeWorld();
  try {
    const eager = projectionOf(world);
    const onUse = projectionOf(world, "on-use");
    const publications = vi.spyOn(world.runReader, "withRunTreeSnapshot");
    declareProjectionWorker(world.authority, "person-lookup-worker-1", 1);

    eager.reconcileWorkerAuthority();
    assert.equal(publications.mock.calls.length, 1);
    onUse.reconcileWorkerAuthority();
    assert.equal(publications.mock.calls.length, 1);

    declareProjectionWorker(world.authority, "person-lookup-worker-2", 2);
    onUse.reconcileWorkerAuthority();
    assert.equal(publications.mock.calls.length, 2);
    eager.reconcileWorkerAuthority();
    assert.equal(publications.mock.calls.length, 3);
    onUse.reconcileWorkerAuthority();
    eager.reconcileWorkerAuthority();
    assert.equal(publications.mock.calls.length, 3);
  } finally { await world.dispose(); }
});

it("decides nothing for a rebuild worker baseline until the authority rebuild sets it, then reports worker changes as eager capture does", async () => {
  const world = await makeWorld();
  try {
    const eager = projectionOf(world);
    const rebuilt = projectionOf(world, "rebuild");
    const listing = vi.spyOn(world.runReader, "list");
    const publications = vi.spyOn(world.runReader, "withRunTreeSnapshot");
    declareProjectionWorker(world.authority, "person-lookup-worker-1", 1);

    rebuilt.reconcileWorkerAuthority();
    assert.equal(listing.mock.calls.length, 0);
    assert.equal(publications.mock.calls.length, 0);

    await rebuilt.rebuildFromAuthority(async () => {});
    eager.rebuildFromAuthority();
    const afterRebuild = publications.mock.calls.length;
    rebuilt.reconcileWorkerAuthority();
    eager.reconcileWorkerAuthority();
    assert.equal(publications.mock.calls.length, afterRebuild);

    declareProjectionWorker(world.authority, "person-lookup-worker-2", 2);
    rebuilt.reconcileWorkerAuthority();
    assert.equal(publications.mock.calls.length, afterRebuild + 1);
    eager.reconcileWorkerAuthority();
    assert.equal(publications.mock.calls.length, afterRebuild + 2);
  } finally { await world.dispose(); }
});

it("reuses the rebuild's live-run facts at the first worker decision without background facts until the run revision moves", async () => {
  const world = await makeWorld();
  try {
    let revision = 1;
    const rebuilt = projectionOf(world, "rebuild", () => revision);
    await rebuilt.rebuildFromAuthority(async () => {});
    const listing = vi.spyOn(world.runReader, "list");

    rebuilt.reconcileWorkerAuthority();
    assert.equal(listing.mock.calls.length, 0);

    revision = 2;
    rebuilt.reconcileWorkerAuthority();
    assert.equal(listing.mock.calls.length, 1);
  } finally { await world.dispose(); }
});

it.each([
  { baseline: "on-use", files: ["backend/app/composition/dashboard/run-detail.ts"] },
  { baseline: "rebuild", files: ["backend/app/composition/dashboard/dashboard-reads.ts"] },
])("passes the $baseline worker baseline only from $files", ({ baseline, files }) => {
  const root = new URL("../../../../src/", import.meta.url);
  const passing = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(path => path.endsWith(".ts") && readFileSync(new URL(path, root), "utf8").includes(`workerBaseline: "${baseline}"`));
  assert.deepEqual(passing, files);
});

it("adopts the model lane's baseline before rebuilding the timeline", () => {
  const timeline = readFileSync(new URL("../../../../src/backend/app/composition/dashboard/timeline.ts", import.meta.url), "utf8");
  assert.match(timeline, /await initializeDashboardReadModel\(readLanes\.model, projection\)[\s\S]*?projection\.rebuildFromTimeline\(\)/u);
});
