import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { requireStoreWitness, storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { createBoundProfileFixture, openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";
import { systemClock } from "../../../../src/rules/time/clock.js";

it.each(["first", "last"])("settles both writes when the dashboard commits %s", async order => {
  const f = await openBoundDatabaseFixture("health-writer", systemClock, {
    profileFixture: () => createBoundProfileFixture({ sharedMachine: true }),
  });
  try {
    const { database, profile: { admission } } = f;
    const at = systemClock.now().toISOString();
    const record = { concern: "disk-space" as const, active: true, occurrence: 1, observedAt: at, createdAt: at, samples: [] };
    const start = database.changes.capturedChangeKey().changeLogSeq;
    const generation = database.changeKey().authorityGeneration;
    const dashboard = () => database.withAuthorityTransaction(repos => repos.notificationHealth.put({ ...record, concern: "backup" }));
    const pending = database.dashboard.writeNotificationHealth([record]);
    if (order === "first") dashboard();
    const { generation: settled, key } = await pending;
    assert.equal(key.authorityGeneration, settled);
    assert.equal(settled, generation + (order === "first" ? 2 : 1));
    assert.equal(requireStoreWitness(storeOwner(admission, admission.profileBinding.profileId), f.path).generation, settled);
    if (order === "last") dashboard();
    assert.equal(database.changeKey().authorityGeneration, generation + 2);
    assert.deepEqual(database.authority.notificationHealth.get("disk-space"), record);
    assert.deepEqual(database.authority.notificationHealth.get("backup"), { ...record, concern: "backup" });
    const changes = database.withAuthorityReadSnapshot(() => database.changes.readChangePage(start));
    assert.deepEqual(changes.map(row => [row.seq, row.table]), [[start + 1, "notification_states"], [start + 2, "notification_states"]]);
    assert.deepEqual(changes.map(row => row.rowKey), (order === "first" ? ["backup", "disk-space"] : ["disk-space", "backup"]).map(id => [id]));
  } finally { await f.close(); }
});

it("rejects an invalid health batch without publishing its first record or advancing the witness", async () => {
  const f = await openBoundDatabaseFixture("health-rejection", systemClock, {
    profileFixture: () => createBoundProfileFixture({ sharedMachine: true }),
  });
  try {
    const { database, profile: { admission } } = f;
    const store = storeOwner(admission, admission.profileBinding.profileId);
    const prior = requireStoreWitness(store, f.path);
    const at = systemClock.now().toISOString();
    const record = { concern: "disk-space" as const, active: true, occurrence: 1, observedAt: at, createdAt: at, samples: [] };
    const unusedClosed = vi.fn();
    await assert.rejects(database.dashboard.writeNotificationHealth([record, { ...record, occurrence: -1 }], undefined, unusedClosed), /witness-write-outcome-unknown/u);
    assert.equal(unusedClosed.mock.calls.length, 0);
    assert.equal(database.authority.notificationHealth.get("disk-space"), undefined);
    assert.deepEqual(requireStoreWitness(store, f.path), prior);
  } finally { await f.close(); }
});

it("closes a worker refused by exclusive custody before submitting any health record", async () => {
  const f = await openBoundDatabaseFixture("health-exclusive");
  try {
    const at = systemClock.now().toISOString();
    const key = f.database.changeKey();
    await assert.rejects(f.database.dashboard.writeNotificationHealth([
      { concern: "disk-space", active: false, occurrence: 0, observedAt: at, createdAt: at, samples: [] },
    ]), /runtime-lifetime-exclusive-lease-held/u);
    assert.deepEqual(f.database.changeKey(), key);
  } finally { await f.close(); }
});
