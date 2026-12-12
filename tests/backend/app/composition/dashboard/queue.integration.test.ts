import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { createCopySamples, sampleWorkerId, type CopySampleSession } from "../../../../../src/backend/app/composition/dashboard/copy-samples.js";
import { RunRecordService } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createComposedDashboardReadHost } from "../../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { DESCRIPTORS, descriptorSetHash } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-database-admission.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import { DashboardDayWireSchema } from "../../../../../src/models/dashboard/projection.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { systemIdFactory } from "../../../../../src/rules/identity/identifiers.js";
import { failure, foundationFixture, terminalizeFixtureFailure } from "../../../../support/helpers/database-foundation/fixtures.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("serves a seeded copy's Queue day and sample Sessions cards from the model without navigation reads", async () => {
  const f = await foundationFixture();
  cleanups.push(() => f.dispose());
  const lanes = createComposedDashboardReadHost({ admission: f.profile.admission, database: f.db, clock: f.clock, lanes: ["navigation", "model"] });
  cleanups.push(() => lanes.close());
  const resolve = (id: string) => id === personLookupDescriptor.id ? personLookupDescriptor : undefined;
  const reader = new RunRecordService({ database: f.db, clock: f.clock, ids: systemIdFactory,
    publishQueued: () => { throw new Error("Queue day cannot publish a run"); }, resolveDescriptor: resolve });
  const session: CopySampleSession = { workflow: "person-lookup", ordinal: 9001, state: "waiting",
    startedAt: f.clock.now().toISOString(), browsers: [{ system: "ucpath", health: "starting", duo: true }] };
  const workerId = sampleWorkerId(session);
  const samples = createCopySamples({ stored: { runIds: [], sessions: [{ workerId, payload: session }] },
    realSlots: () => f.db.authority.workerSlots.list(), changed() {} });
  const projection = createOperatorProjection({ database: f.db, reader, stateRoot: f.root, clock: f.clock, appVersion: "0.1.0",
    descriptorSetHash: descriptorSetHash(DESCRIPTORS.map(descriptor => descriptor.contractFingerprint)), ledger: createTransactionHistory(f.db.authority),
    descriptors: { resolve }, readLanes: { ...lanes, read() { throw new Error("unexpected navigation read"); }
    } }, workerMembers: samples.views, samples });
  const day = searchPartitionDay(new Date(f.run.envelope.enqueuedAt));
  const partial = await projection.requestDashboardDay(day, { omitMonthCounts: true });
  assert.deepEqual(partial.facts.patchBasis?.counts.monthCounts, []);
  const read = await projection.requestDashboardDay(day);
  assert.equal(read.foldedHere, false);
  const wire = DashboardDayWireSchema.parse(JSON.parse(projection.stampDay(day, read, read.dispatchCursor)));
  assert.ok(wire.queueSurfaces.some(row => row.runId === f.run.envelope.runId));
  const card = wire.workerCards.find(row => row.workerId === workerId);
  assert.ok(card?.sample === true);
  assert.equal(card.browsers[0]?.signIn, "needs-duo");
  assert.ok(!wire.workerAuthority.members.some(member => member.workerId === workerId));
  assert.deepEqual(wire.monthCounts, [{ day, count: 1 }]);
  const model = lanes.model;
  assert.ok(model);
  const key = `queue-day:${day}` as const;
  assert.equal(wire.queueSurfaces[0]?.status, "running");
  const peer = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "queue-model-peer" }, f.clock);
  cleanups.push(() => peer.close());
  terminalizeFixtureFailure({ ...f, db: peer }, f.run, failure());
  const seq = peer.changes.capturedChangeKey().changeLogSeq;
  await vi.waitFor(() => assert.equal(model.body(key)?.seq, seq));
  const changed = await projection.requestDashboardDay(day);
  assert.equal(changed.facts.position, seq);
  assert.equal(changed.facts.surfaces[0]?.status, "failed");
  const other = await projection.requestDashboardDay("2025-01-01");
  assert.deepEqual(other.facts.surfaces, []);
  assert.ok(model.body("queue-day:2025-01-01"));
  assert.equal((await projection.requestDashboardDay(day)).dayJson, changed.dayJson);
});
