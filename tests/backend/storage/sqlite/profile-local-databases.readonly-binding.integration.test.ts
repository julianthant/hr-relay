import { testProcessImport } from "../../../support/compiled-process.js";
import { takeStoppedProfileBackupFixture } from "../../../support/helpers/storage/backup-fixtures.js";
import { withStoppedProfileMaintenanceSync, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import childProcesses, { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { it, vi } from "vitest";
import { composeStorageCommand } from "../../../../src/backend/transports/cli/storage-command.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { assertLiveProfileDatabaseBinding, readProfileDatabaseBinding } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import * as readonlySnapshots from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";


const actualSpawn = childProcesses.spawnSync;

it.each(["absent", "empty", "empty with -shm"] as const)("keeps a stopped store unchanged during a guarded live binding read with an %s WAL", async wal => {
  const f = await createBoundProfileFixture();
  const walPath = `${f.path}-wal`, shmPath = `${f.path}-shm`;
  try {
    dropSettledCompanions(f.path);
    const shmBytes = wal === "empty with -shm" ? closedShm(f.path) : undefined;
    if (wal !== "absent") writeFileSync(walPath, "", { flag: "wx", mode: 0o600 });
    if (shmBytes !== undefined) writeFileSync(shmPath, shmBytes, { flag: "wx", mode: 0o600 });
    const shm = lstatSync(shmPath, { bigint: true, throwIfNoEntry: false });
    readonlySnapshots.withReadonlyAuthoritySnapshot(f.path, () => {
      assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding, true);
    });
    assert.equal(existsSync(walPath), wal !== "absent");
    const after = lstatSync(shmPath, { bigint: true, throwIfNoEntry: false });
    assert.deepEqual(after && [after.size, after.mtimeNs, after.ctimeNs], shm && [shm.size, shm.mtimeNs, shm.ctimeNs]);
  } finally { await f.close(); }
});

function dropSettledCompanions(path: string): void {
  assert.equal(lstatSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0, 0);
  rmSync(`${path}-wal`, { force: true }); rmSync(`${path}-shm`, { force: true });
}

function closedShm(path: string): Buffer {
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return readFileSync(`${path}-shm`);
  } finally { database.close(); }
}

it("preserves the exact stopped-backup source witness after pending profile initialization", async () => {
  const f = await createBoundProfileFixture({ pending: "storage" }), clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  copyFileSync("package.json", join(f.workspace, "package.json"));
  try {
    const input = (args: readonly string[]) => composeStorageCommand(rebuildRuntimeIsolation, args, clock, { admission: f.admission });
    assert.equal((await input(["upgrade", "--plan", "--json"])).exitCode, 0);
    assert.equal((await input(["upgrade", "--json"])).exitCode, 0);
    withStoppedProfileMaintenanceSync(f.admission, stopped => AuthorityDatabase.stopped.inspectStoppedUpgrade({
      admission: stopped, path: f.path, processLockRoot: join(f.workspace, rebuildRuntimeIsolation.processLockRoot), clock }));
    const database = new DatabaseSync(f.path, { readOnly: true });
    try { assert.deepEqual(database.prepare("SELECT * FROM settings").all(), []); }
    finally { database.close(); }
    const witness = () => ["", "-wal", "-shm", "-journal"].map(suffix => {
      const stat = lstatSync(`${f.path}${suffix}`, { throwIfNoEntry: false });
      return stat === undefined ? null : [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs];
    });
    const before = witness();
    assert.equal(readProfileDatabaseBinding(f.path).state, "bound");
    assert.deepEqual(witness(), before);
    const backup = await takeStoppedProfileBackupFixture(f.admission, clock);
    assert.equal(backup.state, "verified");
    assert.deepEqual(witness(), before);
  } finally { await f.close(); }
});

it("refuses a source sidecar change during the shared binding read", async () => {
  const f = await createBoundProfileFixture(), createSnapshot = readonlySnapshots.createReadonlyAuthoritySnapshot;
  let changed = false;
  const observed: unknown[] = [];
  const snapshots = vi.spyOn(readonlySnapshots, "createReadonlyAuthoritySnapshot").mockImplementation(path => {
    const snapshot = createSnapshot(path);
    return { ...snapshot, assertUnchanged: () => {
      if (!changed && path === f.path) { changed = true; writeFileSync(`${path}-shm`, "synthetic changed sidecar", { flag: "a", mode: 0o600 }); }
      try { snapshot.assertUnchanged(); }
      catch (error) { observed.push(error); throw error; }
    } };
  });
  try {
    assert.throws(() => readProfileDatabaseBinding(f.path), error => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.message, "profile-database-binding-read-failed");
      assert.equal(error.errors.length, 2); assert.equal(observed.length, 2);
      assert.equal(error.errors[0], observed[0]); assert.equal(error.errors[1], observed[1]);
      assert.equal(error.cause, observed[0]); assert.notEqual(observed[0], observed[1]);
      for (const failure of error.errors) {
        assert.ok(failure instanceof Error); assert.equal(failure.constructor, readonlySnapshots.AuthoritySourceChangedError);
        assert.equal(failure.message, "authority-readonly-source-changed");
      }
      return true;
    });
    assert.equal(changed, true);
  } finally { snapshots.mockRestore(); await f.close(); }
});


it("admits the same genuine profile across a real peer's committed WAL change", async () => {
  const f = await createBoundProfileFixture({ sharedMachine: true }), ready = join(f.workspace, "writer-ready"), commit = join(f.workspace, "commit"),
    committed = join(f.workspace, "committed"), finish = join(f.workspace, "finish");
  let crossed = false;
  const observer = vi.spyOn(childProcesses, "spawnSync").mockImplementation((command, args, options) => {
    if (Array.isArray(args) && typeof args[2] === "string" && args[2].includes("const [path, expected, schema, application, custody]")) {
      writeFileSync(commit, "commit");
      const deadline = performance.now() + 5_000;
      while (!existsSync(committed)) {
        if (performance.now() > deadline) throw new Error("fixture-peer-commit-not-proved");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      crossed = true;
    }
    return actualSpawn(command, args, options);
  });
  syncBuiltinESMExports();
  const writer = spawn(process.execPath, ["--import", testProcessImport(), "--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    import { existsSync, writeFileSync } from "node:fs";
    import { WorkerRuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
    import { acquireSharedRuntimeAdmission } from "./src/backend/storage/admission/admission.ts";
    import { commitWithStoreWitness } from "./src/backend/storage/admission/stopped-store-witness.ts";
    const [path, ready, commit, committed, finish, workspace, profileId, port] = process.argv.slice(1);
    const lifetime = await WorkerRuntimeLifetimeLock.receive(Number(port), () => process.exit(1));
    const machine = acquireSharedRuntimeAdmission(workspace, lifetime);
    const admission = machine.profiles.admitProfile(profileId);
    const db = new DatabaseSync(path);
    db.exec("PRAGMA wal_autocheckpoint=0; SELECT authority_generation FROM database_states");
    writeFileSync(ready, "ready");
    const timer = setInterval(() => {
      if (existsSync(commit) && !existsSync(committed)) {
        db.exec("BEGIN IMMEDIATE; UPDATE database_states SET authority_generation=authority_generation+1,search_generation=search_generation+1 WHERE id=1");
        commitWithStoreWitness({ admission, database: db, path }, () => db.exec("COMMIT"));
        writeFileSync(committed, "committed");
      }
      if (existsSync(finish)) {
        clearInterval(timer); db.close(); admission.release(); machine.release(); process.exit(0);
      }
    }, 5);
  `, f.path, ready, commit, committed, finish, f.workspace, f.admission.profileBinding.profileId, String(f.lifetime.port)],
  { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const exited = new Promise<number | null>((resolve, reject) => { writer.once("exit", resolve); writer.once("error", reject); });
  let output = "";
  assert.ok(writer.stderr);
  writer.stderr.on("data", chunk => { output += String(chunk); });
  try {
    const deadline = performance.now() + 5_000;
    await f.lifetime.share(writer);
    while (!existsSync(ready)) {
      if (performance.now() > deadline) throw new Error("fixture-peer-ready-not-proved");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const baselineDatabase = new DatabaseSync(f.path, { readOnly: true });
    let baseline: number;
    try {
      const generation = baselineDatabase.prepare("SELECT authority_generation AS generation FROM database_states WHERE id=1").get()?.generation;
      assert.equal(typeof generation, "number");
      if (typeof generation !== "number") throw new Error("fixture-generation-required");
      baseline = generation;
    } finally { baselineDatabase.close(); }
    const before = lstatSync(`${f.path}-wal`, { bigint: true });
    const child = f.machine.profiles.admitProfile(f.admission.profileBinding.profileId);
    try { child.assertProfileRuntime(); assert.deepEqual(child.profileBinding, f.admission.profileBinding); }
    finally { child.release(); }
    assert.equal(crossed, true);
    assert.notEqual(lstatSync(`${f.path}-wal`, { bigint: true }).mtimeNs, before.mtimeNs);
    const db = new DatabaseSync(f.path, { readOnly: true });
    try { assert.equal(db.prepare("SELECT authority_generation AS generation FROM database_states WHERE id=1").get()?.generation, baseline + 1); }
    finally { db.close(); }
  } finally {
    observer.mockRestore(); syncBuiltinESMExports(); writeFileSync(finish, "finish");
    try { assert.equal(await exited, 0, output); }
    finally { await f.close(); }
  }
});

it("keeps a caller's actual SQLite writer lock held across live binding observation", async () => {
  const f = await createBoundProfileFixture(), db = new DatabaseSync(f.path);
  try {
    db.exec("BEGIN IMMEDIATE");
    const observer = vi.spyOn(childProcesses, "spawnSync");
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    syncBuiltinESMExports();
    try {
      assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding);
      assert.equal(observer.mock.calls.length, 1);
      const args: unknown = observer.mock.calls[0]?.[1];
      assert.ok(Array.isArray(args));
      assert.equal(args[0], "--input-type=commonjs");
      assert.equal(args.at(-1), "live");
      assert.equal(prepare.mock.calls.length, 0);
    } finally {
      prepare.mockRestore();
      observer.mockRestore();
      syncBuiltinESMExports();
    }
    const peer = spawnSync(process.execPath, ["--input-type=commonjs", "-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1], { timeout: 250 });
      try { db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); process.stdout.write("acquired"); }
      catch (error) { if (error.errcode !== 5) throw error; process.stdout.write("busy"); }
      finally { db.close(); }
    `, f.path], { encoding: "utf8" });
    assert.equal(peer.status, 0, peer.stderr); assert.equal(peer.stdout, "busy");
  } finally { db.exec("ROLLBACK"); db.close(); await f.close(); }
});

it("reads through the WAL without stopped custody, across an open write transaction over an empty WAL", async () => {
  const f = await createBoundProfileFixture();
  try {
    dropSettledCompanions(f.path);
    assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding);
    assert.equal(existsSync(`${f.path}-shm`), true);
    const db = new DatabaseSync(f.path);
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE); BEGIN IMMEDIATE; UPDATE database_states SET authority_generation=authority_generation+1,search_generation=search_generation+1 WHERE id=1");
      assert.equal(lstatSync(`${f.path}-wal`).size, 0);
      const observer = vi.spyOn(childProcesses, "spawnSync"); syncBuiltinESMExports();
      try {
        assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding);
        const args: unknown = observer.mock.calls[0]?.[1];
        assert.equal(observer.mock.calls.length, 1); assert.ok(Array.isArray(args)); assert.equal(args.at(-1), "live");
      } finally { observer.mockRestore(); syncBuiltinESMExports(); }
      db.exec("COMMIT");
      assert.ok(lstatSync(`${f.path}-wal`).size > 0);
    } finally { db.close(); }
  } finally { await f.close(); }
});

it("reads a live peer's committed schema change before it reaches the main database", async () => {
  const f = await createBoundProfileFixture();
  const main = readFileSync(f.path);
  const writer = spawn(process.execPath, ["--input-type=commonjs", "-e", `
    const { DatabaseSync } = require("node:sqlite");
    const [path, version] = process.argv.slice(1);
    const db = new DatabaseSync(path);
    db.exec("PRAGMA wal_autocheckpoint=0; PRAGMA user_version=" + version);
    process.stdin.on("end", () => db.close()).resume();
    process.stdout.write("committed");
  `, f.path, String(CURRENT_AUTHORITY_SCHEMA_VERSION + 1)], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = once(writer, "close");
  let stderr = "";
  writer.stderr.on("data", chunk => { stderr += String(chunk); });
  try {
    const status = await Promise.race([
      once(writer.stdout, "data", { signal: AbortSignal.timeout(10_000) }).then(([chunk]) => String(chunk)),
      exited.then(([code]) => `peer exited ${String(code)}: ${stderr}`),
    ]);
    assert.equal(status, "committed");
    assert.equal(writer.exitCode, null);
    assert.ok(lstatSync(`${f.path}-wal`).size > 0);
    assert.ok(readFileSync(f.path).equals(main));
    assert.throws(() => assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding), /profile-database-schema-mismatch/u);
  } finally {
    writer.stdin.end();
    try { assert.deepEqual(await exited, [0, null], stderr); }
    finally { await f.close(); }
  }
});

it("refuses foreign binding and a noncurrent schema at the live boundary", async () => {
  const f = await createBoundProfileFixture(), foreign = await createBoundProfileFixture();
  try {
    assert.throws(() => assertLiveProfileDatabaseBinding(f.path, foreign.admission.profileBinding), /profile-database-binding-mismatch/u);
    const db = new DatabaseSync(f.path);
    try { db.exec(`PRAGMA user_version=${String(CURRENT_AUTHORITY_SCHEMA_VERSION + 1)}`); }
    finally { db.close(); }
    assert.throws(() => assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding), /profile-database-schema-mismatch/u);
    const application = new DatabaseSync(f.path);
    try { application.exec(`PRAGMA user_version=${String(CURRENT_AUTHORITY_SCHEMA_VERSION)}; PRAGMA application_id=0`); }
    finally { application.close(); }
    assert.throws(() => assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding), /profile-database-schema-mismatch/u);
  } finally { await foreign.close(); await f.close(); }
});

it("refuses a replaced main inode even when its copied binding matches", async () => {
  const f = await createBoundProfileFixture(), replacement = join(f.stateRoot, "replacement.db");
  copyFileSync(f.path, replacement);
  let replaced = false;
  const observer = vi.spyOn(childProcesses, "spawnSync").mockImplementation((command, args, options) => {
    if (Array.isArray(args) && typeof args[2] === "string" && args[2].includes("const [path, expected, schema, application, custody]") && args[3] === f.path) {
      renameSync(replacement, f.path); replaced = true;
    }
    return actualSpawn(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding), /profile-database-identity-changed/u);
    assert.equal(replaced, true);
  } finally { observer.mockRestore(); syncBuiltinESMExports(); await f.close(); }
});

it.each(["symlink", "hardlink", "public", "journal"] as const)("refuses unsafe live source companions: %s", async kind => {
  const f = await createBoundProfileFixture(), companion = `${f.path}${kind === "journal" ? "-journal" : "-wal"}`;
  try {
    rmSync(companion, { force: true });
    if (kind === "symlink") symlinkSync(f.path, companion);
    else if (kind === "hardlink") linkSync(f.path, companion);
    else writeFileSync(companion, "unsafe", { mode: kind === "public" ? 0o666 : 0o600 });
    if (kind === "public") chmodSync(companion, 0o666);
    assert.throws(() => assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding),
      kind === "journal" ? /authority-readonly-source-journal-unsettled/u : /profile-database-identity-invalid/u);
  } finally { rmSync(companion, { force: true }); await f.close(); }
});

it("does not issue runtime children from released machines or malformed selectors", async () => {
  const f = await createBoundProfileFixture(), claim = f.admission.profileBinding.profileId;
  try {
    assert.throws(() => Reflect.apply(f.machine.profiles.admitProfile.bind(f.machine), f.machine, [{ profileId: claim, phase: "runtime" }]), /Invalid input: expected string/u);
    f.admission.release(); f.machine.release();
    assert.throws(() => f.machine.profiles.admitProfile(claim), /runtime-admission: missing or released admission/u);
  } finally { await f.close(); }
});


it("refuses a missing canonical live database without recreating it or sidecars", async () => {
  const f = await createBoundProfileFixture(), binding = f.admission.profileBinding;
  try {
    const companions = () => ["-wal", "-shm", "-journal"].map(suffix => existsSync(`${f.path}${suffix}`)
      ? createHash("sha256").update(readFileSync(`${f.path}${suffix}`)).digest("hex") : null);
    const before = companions();
    rmSync(f.path);
    assert.throws(() => assertLiveProfileDatabaseBinding(f.path, binding), /profile-database-binding-required/u);
    assert.equal(existsSync(f.path), false);
    assert.deepEqual(companions(), before);
  } finally { await f.close(); }
});


async function committedWalFixture(change: "valid" | "schema" | "application" = "valid") {
  const f = await createBoundProfileFixture();
  try {
    const database = new DatabaseSync(f.path);
    let baseline: number;
    try {
      const generation = database.prepare("SELECT authority_generation AS generation FROM database_states WHERE id=1").get()?.generation;
      if (typeof generation !== "number") throw new Error("fixture-generation-required");
      baseline = generation;
    } finally { database.close(); }
    assert.equal(existsSync(`${f.path}-wal`), false);
    assert.equal(existsSync(`${f.path}-shm`), false);
    const main = readFileSync(f.path);
    const writer = spawnSync(process.execPath, ["--input-type=commonjs", "-e", `
      const { DatabaseSync } = require("node:sqlite");
      const [path, change, schema] = process.argv.slice(1);
      const database = new DatabaseSync(path);
      database.exec("PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE; UPDATE database_states SET authority_generation=authority_generation+1,search_generation=search_generation+1 WHERE id=1");
      if (change === "schema") database.exec("PRAGMA user_version=" + String(Number(schema) + 1));
      if (change === "application") database.exec("PRAGMA application_id=0");
      database.exec("COMMIT");
      process.exit(0);
    `, f.path, change, String(CURRENT_AUTHORITY_SCHEMA_VERSION)], { encoding: "utf8" });
    assert.equal(writer.signal, null); assert.equal(writer.status, 0, writer.stderr);
    assert.ok(existsSync(`${f.path}-wal`)); assert.ok(existsSync(`${f.path}-shm`));
    assert.ok(readFileSync(f.path).equals(main), "writer checkpointed the main database");
    return { f, baseline, main, wal: readFileSync(`${f.path}-wal`) };
  } catch (error) { await f.close(); throw error; }
}

it.each(["zero", "truncated", "magic", "version", "page-size", "checksum"] as const)("refuses private malformed WAL header: %s without changing authoritative bytes", async mutation => {
  const { f, main, wal } = await committedWalFixture(), companion = `${f.path}-wal`;
  try {
    const damaged = mutation === "zero" ? Buffer.alloc(32) : mutation === "truncated" ? wal.subarray(0, 31) : Buffer.from(wal);
    if (mutation === "magic") damaged.writeUInt32BE(0, 0);
    if (mutation === "version") damaged.writeUInt32BE(0, 4);
    if (mutation === "page-size") damaged.writeUInt32BE(513, 8);
    if (mutation === "checksum") damaged[24] = (damaged[24] ?? 0) ^ 1;
    writeFileSync(companion, damaged);
    const names = ["", "-wal", "-shm", "-journal"];
    const snapshot = () => names.filter(name => existsSync(`${f.path}${name}`)).map(name => ({ name,
      digest: createHash("sha256").update(readFileSync(`${f.path}${name}`)).digest("hex") }));
    const before = snapshot();
    assert.deepEqual(before.map(value => value.name), ["", "-wal", "-shm"]);
    assert.throws(() => assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding), /profile-database-companion-malformed/u);
    assert.deepEqual(snapshot(), before);
    assert.ok(readFileSync(f.path).equals(main));
  } finally { await f.close(); }
});

it.each(["valid", "schema", "application"] as const)("rebuilds private uninitialized SHM and retains authoritative WAL-only state: %s", async change => {
  const { f, baseline, main, wal } = await committedWalFixture(change);
  try {
    writeFileSync(`${f.path}-shm`, Buffer.alloc(32_768));
    assert.equal(readFileSync(`${f.path}-shm`).every(byte => byte === 0), true);
    if (change === "valid") {
      assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding);
      const observed = spawnSync(process.execPath, ["--input-type=commonjs", "-e", `
        const { DatabaseSync } = require("node:sqlite");
        const database = new DatabaseSync(process.argv[1], { readOnly: true });
        try { process.stdout.write(String(database.prepare("SELECT authority_generation AS generation FROM database_states WHERE id=1").get().generation)); }
        finally { database.close(); }
      `, f.path], { encoding: "utf8" });
      assert.equal(observed.status, 0, observed.stderr); assert.equal(observed.stdout, String(baseline + 1));
    } else assert.throws(() => assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding), /profile-database-schema-mismatch/u);
    assert.equal(readFileSync(`${f.path}-shm`).some(byte => byte !== 0), true, "SQLite did not rebuild its private coordination cache");
    assert.ok(readFileSync(f.path).equals(main), "live observer changed authoritative main bytes");
    assert.ok(readFileSync(`${f.path}-wal`).equals(wal), "live observer changed authoritative WAL bytes");
  } finally { await f.close(); }
});

it("accepts an empty WAL while preserving authoritative main bytes", async () => {
  const f = await createBoundProfileFixture();
  try {
    const database = new DatabaseSync(f.path);
    try { database.prepare("SELECT authority_generation FROM database_states WHERE id=1").get(); }
    finally { database.close(); }
    const main = readFileSync(f.path);
    writeFileSync(`${f.path}-wal`, Buffer.alloc(0), { mode: 0o600, flag: "wx" });
    assertLiveProfileDatabaseBinding(f.path, f.admission.profileBinding);
    assert.ok(readFileSync(f.path).equals(main));
    assert.equal(readFileSync(`${f.path}-wal`).length, 0);
  } finally { await f.close(); }
});


it("takes and disposes a fresh strict snapshot for every ordinary binding read", async () => {
  const f = await createBoundProfileFixture(), capture = readonlySnapshots.createReadonlyAuthoritySnapshot, copies: string[] = [];
  const observer = vi.spyOn(readonlySnapshots, "createReadonlyAuthoritySnapshot").mockImplementation(path => {
    const snapshot = capture(path); copies.push(snapshot.path); return snapshot;
  });
  try {
    for (let count = 0; count < 2; count++) {
      const binding = readProfileDatabaseBinding(f.path);
      assert.equal(binding.state, "bound");
      if (binding.state !== "bound") throw new Error("fixture binding required");
      assert.equal(binding.binding.profileId, f.admission.profileBinding.profileId);
      assert.equal(binding.binding.installationId, f.admission.profileBinding.installationId);
      assert.equal(copies.length, count + 1);
      assert.equal(copies.every(path => !existsSync(path)), true);
    }
    assert.notEqual(copies[0], copies[1]);
  } finally { observer.mockRestore(); await f.close(); }
});

it.each([9, 10, 11, 12, 13, 14, CURRENT_AUTHORITY_SCHEMA_VERSION, CURRENT_AUTHORITY_SCHEMA_VERSION + 1])("accepts only supported bound database version %s", async version => {
  const f = await createBoundProfileFixture();
  const expectedBinding = f.admission.profileBinding;
  try {
    const raw = new DatabaseSync(f.path);
    try { raw.exec(`PRAGMA user_version=${version}`); } finally { raw.close(); }
    if (version > CURRENT_AUTHORITY_SCHEMA_VERSION) assert.throws(() => readProfileDatabaseBinding(f.path), /profile-database-schema-mismatch/u);
    else {
      const result = readProfileDatabaseBinding(f.path);
      assert.equal(result.schemaVersion, version);
      assert.equal(result.state, "bound");
      if (result.state !== "bound") throw new Error("bound fixture required");
      assert.deepEqual(result.binding, expectedBinding);
    }
  } finally {
    const raw = new DatabaseSync(f.path);
    try { raw.exec(`PRAGMA user_version=${CURRENT_AUTHORITY_SCHEMA_VERSION}`); } finally { raw.close(); }
    await f.close();
  }
});
