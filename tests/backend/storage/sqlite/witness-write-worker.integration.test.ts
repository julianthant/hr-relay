import assert from "node:assert/strict";
import { it } from "vitest";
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
    const pending = database.writeNotificationHealth([record]);
    if (order === "first") dashboard();
    const settled = await pending;
    assert.equal(settled, generation + (order === "first" ? 2 : 1));
    assert.equal(requireStoreWitness(storeOwner(admission, admission.profileBinding.profileId), f.path).generation, settled);
    if (order === "last") dashboard();
    assert.equal(database.changeKey().authorityGeneration, generation + 2);
    assert.deepEqual(database.authority.notificationHealth.get("disk-space"), record);
    assert.deepEqual(database.authority.notificationHealth.get("backup"), { ...record, concern: "backup" });
    const changes = database.changes.readChangePage(start);
    assert.deepEqual(changes.map(row => [row.seq, row.table]), [[start + 1, "notification_states"], [start + 2, "notification_states"]]);
    assert.deepEqual(changes.map(row => row.rowKey), (order === "first" ? ["backup", "disk-space"] : ["disk-space", "backup"]).map(id => [id]));
  } finally { await f.close(); }
});
