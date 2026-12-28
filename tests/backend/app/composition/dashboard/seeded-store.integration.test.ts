import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import type { StartupCleanup } from "../../../../../src/backend/app/composition/dashboard/runtime-contracts.js";
import { openSeededStore } from "../../../../../src/backend/app/composition/dashboard/seeded-store.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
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

function stageWal(path: string, change: "valid" | "binding" | "generation") {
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
      } else database.exec("PRAGMA user_version=" + String(database.prepare("PRAGMA user_version").get()?.user_version));
      assert.ok(lstatSync(donor + "-wal").size > 32);
      copyFileSync(donor + "-wal", path + "-wal", constants.COPYFILE_EXCL);
      if (change === "valid") copyFileSync(donor + "-shm", path + "-shm", constants.COPYFILE_EXCL);
    } finally { database.close(); }
  } finally { rmSync(root, { recursive: true }); }
}

const snapshots = () => readdirSync(tmpdir()).filter(name => name.startsWith(`${readonlyAuthorityCopyPrefix}${process.pid}-`)).sort();

async function checkStartup(workspace: string, refusal?: RegExp) {
  const before = fingerprint(workspace);
  const copies = snapshots();
  const lock = await RuntimeLifetimeLock.acquire(0);
  const cleanups: StartupCleanup[] = [() => lock.close()];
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
  } finally {
    const failures: unknown[] = [];
    for (const close of cleanups.reverse()) {
      try { await close(); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures);
  }
  assert.equal(fingerprint(workspace), before);
  assert.deepEqual(snapshots(), copies);
  if (preview) assert.equal(existsSync(preview), false);
}

it.each([
  { change: "valid", refusal: undefined },
  { change: "binding", refusal: /profile-database-binding-mismatch/u },
  { change: "generation", refusal: /stopped-store-witness-generation/u },
  { change: "malformed", refusal: /profile-database-companion-malformed/u },
] as const)("preserves a settled seed and its subsequent $change WAL at admission and closure", async ({ change, refusal }) => {
  const fixture = await createBoundProfileFixture();
  try {
    AuthorityDatabase.open({ path: fixture.path, busyTimeoutMs: 500, migrationOwner: "preview-fixture" }).close();
    await fixture.closeController();
    assert.equal(existsSync(fixture.path + "-wal"), false);
    assert.equal(existsSync(fixture.path + "-shm"), false);
    await checkStartup(fixture.workspace);
    if (change === "malformed") writeFileSync(fixture.path + "-wal", "invalid", { mode: 0o600, flag: "wx" });
    else stageWal(fixture.path, change);
    await checkStartup(fixture.workspace, refusal);
  } finally { await fixture.close(); }
});
