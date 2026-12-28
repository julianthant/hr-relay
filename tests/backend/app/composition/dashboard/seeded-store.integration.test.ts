import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, { constants, copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import type { StartupCleanup } from "../../../../../src/backend/app/composition/dashboard/runtime-contracts.js";
import { openSeededStore } from "../../../../../src/backend/app/composition/dashboard/seeded-store.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../../src/backend/storage/source-closure.js";
import { AuthorityDatabase as NativeDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import { openPreviewReadLane } from "../../../../../src/backend/storage/sqlite/read-lane-admission.js";
import { readonlyAuthorityCopyPrefix } from "../../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { AuthorityDatabase, createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";

function fingerprint(root: string) {
  const digest = createHash("sha256");
  for (const name of readdirSync(root, { recursive: true }).map(String).sort()) {
    const path = join(root, name);
    const info = lstatSync(path);
    assert.ok(info.isDirectory() || info.isFile());
    digest.update(JSON.stringify([name, info.isDirectory() ? null : info.size]));
    if (info.isFile()) digest.update(readFileSync(path));
  }
  return digest.digest("hex");
}

function stageWal(path: string, change: "valid" | "binding" | "generation" | "schema" | "application") {
  const root = mkdtempSync(join(tmpdir(), "relay-wal-fixture-"));
  const donor = join(root, "state.db");
  try {
    copyFileSync(path, donor);
    const database = new DatabaseSync(donor);
    try {
      database.exec("PRAGMA wal_autocheckpoint=0");
      if (change === "binding") {
        database.exec("DROP TRIGGER database_states_binding_immutable");
        database.prepare("UPDATE database_states SET profile_id=? WHERE id=1").run(randomUUID());
      } else if (change === "generation") {
        database.exec("UPDATE database_states SET authority_generation=authority_generation+1,search_generation=search_generation+1 WHERE id=1");
      } else if (change === "schema") database.exec("PRAGMA user_version=0");
      else if (change === "application") database.exec("PRAGMA application_id=0");
      else database.exec("PRAGMA user_version=" + String(database.prepare("PRAGMA user_version").get()?.user_version));
      assert.ok(lstatSync(donor + "-wal").size > 32);
      copyFileSync(donor + "-wal", path + "-wal", constants.COPYFILE_EXCL);
      if (change === "valid") copyFileSync(donor + "-shm", path + "-shm", constants.COPYFILE_EXCL);
    } finally { database.close(); }
  } finally { rmSync(root, { recursive: true }); }
}

const snapshots = () => readdirSync(tmpdir()).filter(name => name.startsWith(`${readonlyAuthorityCopyPrefix}${process.pid}-`)).sort();

async function drain(cleanups: StartupCleanup[], failures: unknown[] = []) {
  for (const close of cleanups.reverse()) {
    try { await close(); }
    catch (error) { failures.push(error); }
  }
  return failures;
}

async function checkStartup(workspace: string, refusal?: RegExp) {
  const before = fingerprint(workspace);
  const copies = snapshots();
  const lock = await RuntimeLifetimeLock.acquire(0);
  const cleanups: StartupCleanup[] = [() => lock.close()];
  const failures: unknown[] = [];
  const open = () => openSeededStore(workspace, lock, cleanups);
  let preview: string | undefined;
  try {
    if (refusal) assert.throws(open, refusal);
    else {
      const store = open();
      assert.ok(store.database);
      preview = store.lane.start.stateRoot;
      assert.equal(store.profile.state, "active");
      assert.ok(existsSync(preview));
    }
    assert.equal(fingerprint(workspace), before);
  } catch (error) {
    failures.push(error);
  } finally {
    await drain(cleanups, failures);
  }
  if (failures.length) throw new AggregateError(failures);
  assert.equal(fingerprint(workspace), before);
  assert.deepEqual(snapshots(), copies);
  if (preview) assert.equal(existsSync(preview), false);
}

it.each([
  { change: "valid", refusal: undefined },
  { change: "binding", refusal: /profile-database-binding-mismatch/u },
  { change: "generation", refusal: /stopped-store-witness-generation/u },
  { change: "schema", refusal: /profile-database-schema-mismatch/u },
  { change: "application", refusal: /profile-database-schema-mismatch/u },
  { change: "malformed", refusal: /profile-database-companion-malformed/u },
] as const)("preserves a settled seed and its subsequent $change WAL at admission and closure", async ({ change, refusal }) => {
  const fixture = await createBoundProfileFixture();
  const failures: unknown[] = [];
  try {
    AuthorityDatabase.open({ path: fixture.path, busyTimeoutMs: 500, migrationOwner: "preview-fixture" }).close();
    await fixture.closeController();
    assert.equal(existsSync(fixture.path + "-wal"), false);
    assert.equal(existsSync(fixture.path + "-shm"), false);
    await checkStartup(fixture.workspace);
    if (change === "malformed") writeFileSync(fixture.path + "-wal", "invalid", { mode: 0o600, flag: "wx" });
    else stageWal(fixture.path, change);
    await checkStartup(fixture.workspace, refusal);
  } catch (error) {
    const causes: unknown[] = error instanceof AggregateError ? error.errors : [];
    if (causes.length) failures.push(...causes);
    else failures.push(error);
  } finally {
    await drain([() => fixture.close()], failures);
  }
  if (failures.length) throw new AggregateError(failures);
});

it("refuses seeded admission during profile setup without creating an authority", async () => {
  const fixture = await createBoundProfileFixture({ pending: "storage" });
  try {
    const before = fingerprint(fixture.workspace);
    assert.equal(existsSync(fixture.path), false);
    assert.throws(() => fixture.machine.profiles.admitSeededProfile(fixture.admission.profileBinding.profileId), /seeded-profile-not-ready/u);
    assert.equal(fingerprint(fixture.workspace), before);
  } finally { await fixture.close(); }
});

it.each(["generation WAL", "replacement identity"])("refuses a %s installed after witness verification as preview copying starts", async change => {
  const fixture = await createBoundProfileFixture({ sharedMachine: true });
  const cleanups: StartupCleanup[] = [];
  const failures: unknown[] = [];
  try {
    AuthorityDatabase.open({ path: fixture.path, busyTimeoutMs: 500, migrationOwner: "preview-fixture" }).close();
    assert.equal(existsSync(fixture.path + "-wal"), false);
    const admission = fixture.machine.profiles.admitSeededProfile(fixture.admission.profileBinding.profileId);
    cleanups.push(() => admission.release());
    let changed: string | undefined;
    try {
      assert.throws(() => openPreviewReadLane(admission, resource => {
        cleanups.push(() => resource.close());
        if (changed !== undefined) return;
        if (change === "generation WAL") stageWal(fixture.path, "generation");
        else {
          const original = fixture.path + ".original";
          renameSync(fixture.path, original);
          copyFileSync(original, fixture.path, constants.COPYFILE_EXCL);
        }
        changed = fingerprint(fixture.workspace);
      }), /authority-readonly-source-changed/u);
      assert.ok(changed);
      assert.equal(fingerprint(fixture.workspace), changed);
    } finally {
      await drain(cleanups, failures);
    }
    if (failures.length === 0) {
      assert.throws(() => admission.assertLive(), /missing or released admission/u);
      assert.equal(fingerprint(fixture.workspace), changed);
    }
  } catch (error) {
    failures.unshift(error);
  } finally {
    await drain([() => fixture.close()], failures);
  }
  if (failures.length) throw new AggregateError(failures);
});

it("reports the retained lane failure on release and still closes the preview and profile", async () => {
  const fixture = await createBoundProfileFixture();
  try {
    await fixture.closeController();
    const before = fingerprint(fixture.workspace);
    const lock = await RuntimeLifetimeLock.acquire(0);
    const cleanups: StartupCleanup[] = [() => lock.close()];
    const failure = new AuthoritySourceClosureUnprovedError([new Error("preview-reader-close")]);
    let failures: unknown[];
    let preview: string;
    let profile: ReturnType<typeof fixture.machine.profiles.admitSeededProfile>;
    try {
      const store = openSeededStore(fixture.workspace, lock, cleanups);
      assert.ok(store.database);
      profile = store.admission;
      preview = store.lane.start.stateRoot;
      store.lane.admission.retainSourceClosure(failure);
      assert.equal(fingerprint(fixture.workspace), before);
    } finally { failures = await drain(cleanups); }
    assert.equal(failures.length, 1);
    assert.ok(failures[0] === failure);
    assert.equal(existsSync(preview), false);
    assert.throws(() => profile.assertLive(), /missing or released admission/u);
    assert.equal(fingerprint(fixture.workspace), before);
  } finally { await fixture.close(); }
});

it.each(["generation", "valid"] as const)("rejects a transient %s WAL copied and removed before the final source check", async change => {
  const fixture = await createBoundProfileFixture({ sharedMachine: true });
  const cleanups: StartupCleanup[] = [];
  const failures: unknown[] = [];
  try {
    AuthorityDatabase.open({ path: fixture.path, busyTimeoutMs: 500, migrationOwner: "preview-fixture" }).close();
    const before = fingerprint(fixture.workspace);
    const admission = fixture.machine.profiles.admitSeededProfile(fixture.admission.profileBinding.profileId);
    cleanups.push(() => admission.release());
    const restore: StartupCleanup[] = [];
    let preview: string | undefined;
    try {
      const wal = fixture.path + "-wal";
      const copy = fs.copyFileSync;
      const steps: string[] = [];
      const spy = vi.spyOn(fs, "copyFileSync");
      restore.push(syncBuiltinESMExports, () => spy.mockRestore());
      spy.mockImplementation((source, destination, mode) => {
        copy(source, destination, mode);
        if (source === fixture.path && preview === undefined) {
          preview = dirname(String(destination));
          stageWal(fixture.path, change);
          steps.push("installed");
        } else if (source === wal) {
          assert.ok(readFileSync(destination).equals(readFileSync(wal)));
          steps.push("copied");
        } else if (source === join(fixture.stateRoot, "timeline.db")) {
          rmSync(wal);
          if (change === "valid") rmSync(fixture.path + "-shm");
          steps.push("removed");
        }
      });
      syncBuiltinESMExports();
      assert.throws(() => openPreviewReadLane(admission, resource => cleanups.push(() => resource.close())), /authority-readonly-source-changed/u);
      assert.deepEqual(steps, ["installed", "copied", "removed"]);
      assert.ok(preview);
      assert.ok(existsSync(join(preview, "state.db-wal")));
      assert.equal(fingerprint(fixture.workspace), before);
    } finally {
      await drain(restore, failures);
      await drain(cleanups, failures);
    }
    if (failures.length === 0) {
      assert.equal(existsSync(preview), false);
      assert.equal(fingerprint(fixture.workspace), before);
    }
  } catch (error) {
    failures.unshift(error);
  } finally {
    await drain([() => fixture.close()], failures);
  }
  if (failures.length) throw new AggregateError(failures);
});

it("refuses a different opened generation and drains the partial preview despite a reader close error", async () => {
  const fixture = await createBoundProfileFixture({ sharedMachine: true });
  const cleanups: StartupCleanup[] = [];
  try {
    const before = fingerprint(fixture.workspace);
    const admission = fixture.machine.profiles.admitSeededProfile(fixture.admission.profileBinding.profileId);
    cleanups.push(() => admission.release());
    const failure = new Error("synthetic-reader-close");
    let reader: AuthorityDatabase | undefined;
    let checked = false;
    let failures: unknown[];
    try {
      assert.throws(() => openPreviewReadLane(admission, resource => {
        cleanups.push(() => resource.close());
        if (!(resource instanceof NativeDatabase)) return;
        reader = resource;
        const meta = resource.getMeta();
        vi.spyOn(resource, "getMeta").mockImplementationOnce(() => {
          checked = true;
          return { ...meta, authorityGeneration: meta.authorityGeneration + 1 };
        });
        const close = resource.close.bind(resource);
        vi.spyOn(resource, "close").mockImplementationOnce(() => {
          close();
          throw failure;
        });
      }), /authority-readonly-source-changed/u);
      assert.ok(checked);
      assert.ok(reader);
    } finally { failures = await drain(cleanups); }
    assert.equal(failures.length, 1);
    assert.ok(failures[0] === failure);
    assert.throws(() => reader?.getMeta(), /closed/u);
    assert.throws(() => admission.assertLive(), /missing or released admission/u);
    assert.equal(fingerprint(fixture.workspace), before);
  } finally { await fixture.close(); }
});
