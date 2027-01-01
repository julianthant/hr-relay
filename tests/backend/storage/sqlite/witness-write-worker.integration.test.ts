import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { it, vi } from "vitest";
import { dashboardStopCauses } from "../../../../src/backend/app/bootstrap/process-crash.js";
import * as backendEntry from "../../../../src/backend/app/host/backend-entry.js";
import { serializeErrorCauses } from "../../../../src/models/failures/error-origins.js";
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

it("writes a health record while checkpoints keep rewriting the live database files", async () => {
  const f = await openBoundDatabaseFixture("health-checkpoint", systemClock, {
    profileFixture: () => createBoundProfileFixture({ sharedMachine: true }),
  });
  const peer = new DatabaseSync(f.path, { timeout: 5000 });
  try {
    const { database, profile: { admission } } = f;
    const at = systemClock.now().toISOString();
    const record = { concern: "disk-space" as const, active: true, occurrence: 1, observedAt: at, createdAt: at, samples: [] };
    const generation = database.changeKey().authorityGeneration;
    let settled = false;
    const checkpointUntilSettled = async () => {
      while (!settled) {
        peer.exec("UPDATE database_states SET updated_at=updated_at WHERE id=1; PRAGMA wal_checkpoint(TRUNCATE)");
        await delay(5);
      }
    };
    const [write] = await Promise.all([
      database.dashboard.writeNotificationHealth([record]).finally(() => { settled = true; }), checkpointUntilSettled(),
    ]);
    assert.equal(write.generation, generation + 1);
    assert.deepEqual(database.authority.notificationHealth.get("disk-space"), record);
    assert.equal(requireStoreWitness(storeOwner(admission, admission.profileBinding.profileId), f.path).generation, generation + 1);
  } finally {
    peer.close();
    await f.close();
  }
});

it("reports only the runtime control token when the health helper cannot see the installation locator", async () => {
  const f = await openBoundDatabaseFixture("health-control", systemClock, {
    profileFixture: () => createBoundProfileFixture({ sharedMachine: true }),
  });
  const preload = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { basename } from "node:path";
    if (process.argv[1]?.endsWith("witness-write-worker.ts")) {
      const exists = fs.existsSync;
      fs.existsSync = path => typeof path === "string" && basename(path) === "installation.json" ? false : exists(path);
      syncBuiltinESMExports();
    }
  `;
  const args = backendEntry.workerExecArgv();
  const launch = vi.spyOn(backendEntry, "workerExecArgv").mockReturnValueOnce([
    ...args, "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
  ]);
  try {
    const at = systemClock.now().toISOString();
    const key = f.database.changeKey();
    await assert.rejects(f.database.dashboard.writeNotificationHealth([
      { concern: "disk-space", active: true, occurrence: 1, observedAt: at, createdAt: at, samples: [] },
    ]), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.message, "authority-source-closure-unproved");
      const failures: readonly unknown[] = error.errors;
      assert.deepEqual(failures.map(failure => failure instanceof Error ? failure.message : undefined),
        ["witness-write-admission-release-unproved", "witness-write-admission-exited"]);
      assert.deepEqual(dashboardStopCauses(failures[1]).slice(1), [
        { name: "Error", code: "WITNESS_WRITE_EXIT_CODE_1", origin: "witness-write-exit-code-1" },
        { name: "Error", code: "RUNTIME_CONTROL", origin: "runtime-control" },
      ]);
      return true;
    });
    assert.deepEqual(f.database.changeKey(), key);
    assert.equal(f.database.authority.notificationHealth.get("disk-space"), undefined);
  } finally {
    launch.mockRestore();
    await f.close();
  }
});

it("refuses a store whose generation left its witness and names the refusal with the exit code", async () => {
  const f = await openBoundDatabaseFixture("health-generation", systemClock, {
    profileFixture: () => createBoundProfileFixture({ sharedMachine: true }),
  });
  const peer = new DatabaseSync(f.path, { timeout: 5000 });
  const advance = (step: number) => {
    peer.prepare("UPDATE database_states SET authority_generation=authority_generation+?,search_generation=search_generation+? WHERE id=1").run(step, step);
  };
  try {
    const at = systemClock.now().toISOString();
    advance(1);
    await assert.rejects(f.database.dashboard.writeNotificationHealth([
      { concern: "disk-space", active: true, occurrence: 1, observedAt: at, createdAt: at, samples: [] },
    ]), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.message, "authority-source-closure-unproved");
      const failures: readonly unknown[] = error.errors;
      assert.deepEqual(failures.map(failure => failure instanceof Error ? failure.message : undefined),
        ["witness-write-admission-release-unproved", "witness-write-admission-exited"]);
      const codes = serializeErrorCauses(failures[1]).map(cause => cause.code);
      assert.equal(codes[1], "WITNESS_WRITE_EXIT_CODE_1");
      assert.ok(codes.includes("STOPPED_STORE_WITNESS_GENERATION"), codes.join());
      return true;
    });
    assert.equal(f.database.authority.notificationHealth.get("disk-space"), undefined);
  } finally {
    advance(-1);
    peer.close();
    await f.close();
  }
});
