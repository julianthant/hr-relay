import { syncBuiltinESMExports } from "node:module";
import { readonlyAuthorityCopyPrefix } from "../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import assert from "node:assert/strict";
import fs, { fstatSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { darwinWitness } from "../../../src/backend/storage/private-path.js";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { prepareApplicationDataWorkspace } from "../../../src/backend/app/composition/startup-person-stores.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { withVerifiedBackupCopy } from "../../../src/backend/storage/sqlite/verified-backup-copy.js";
import { hasUnprovedSourceClosure } from "../../../src/backend/storage/source-closure.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";

const [point, workspace, target, pin] = z.tuple([z.enum(["before commit", "after commit", "close", "reader disposal", "dual disposal", "witness disposal", "lost lock", "WAL failure"]), z.string(), z.string(), z.string()]).parse(process.argv.slice(2));
const lifetime = await RuntimeLifetimeLock.acquire(0);
const start = () => prepareApplicationDataWorkspace(workspace, target, lifetime, { hostFacts: { primaryDisplay: null } });
function containsFailure(error: unknown, fault: Error): boolean {
  return error === fault || error instanceof AggregateError && error.errors.some(child => containsFailure(child, fault))
    || error instanceof Error && containsFailure(error.cause, fault);
}

if (point.endsWith("disposal")) {
  const primary = new Error("layout-read-fault"), cleanup = new Error("layout-disposal-fault");
  const remove = fs.rmSync, execute = Reflect.get(DatabaseSync.prototype, "exec");
  let attempts = 0, reading = false;
  const prior = readFileSync(pin);
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "PRAGMA query_only=ON; BEGIN" && fs.existsSync(pin.replace(/\.pin$/u, ".lock")) === (point === "witness disposal")) {
      reading = true;
      if (point === "dual disposal") throw primary;
    }
    execute.call(this, sql);
  };
  fs.rmSync = (path, options) => {
    if (reading && basename(String(path)).startsWith(readonlyAuthorityCopyPrefix + process.pid + "-")) {
      attempts++;
      throw cleanup;
    }
    remove(path, options);
  };
  syncBuiltinESMExports();
  await assert.rejects(start(), error => {
    assert.ok(hasUnprovedSourceClosure(error));
    assert.ok(containsFailure(error, cleanup));
    assert.equal(containsFailure(error, primary), point === "dual disposal");
    return true;
  });
  assert.throws(() => lifetime.assertSourceCustody(), hasUnprovedSourceClosure);
  await assert.rejects(lifetime.close(), hasUnprovedSourceClosure);
  assert.deepEqual(readFileSync(pin), prior);
  assert.equal(attempts, 1);
  process.exit(0);
}
if (point === "close") {
  const primary = new Error("layout-primary-fault"), cleanup = new Error("layout-copy-release-fault");
  let releases = 0;
  const copy = { release() {
    releases++;
    throw cleanup;
  } };
  assert.throws(() => withVerifiedBackupCopy(copy, () => { throw primary; }), error => {
    assert.ok(error instanceof AggregateError && hasUnprovedSourceClosure(error));
    assert.deepEqual(error.errors, [primary, cleanup]);
    assert.equal(error.cause, primary);
    return true;
  });
  assert.equal(releases, 1);
  let calls = 0;
  AuthorityDatabase.prototype.withAuthorityTransaction = () => { throw primary; };
  const close = Reflect.get(AuthorityDatabase.prototype, "close");
  AuthorityDatabase.prototype.close = function () {
    calls++;
    close.call(this);
    throw cleanup;
  };
  await assert.rejects(start(), error => {
    assert.ok(hasUnprovedSourceClosure(error));
    assert.ok(containsFailure(error, primary));
    assert.ok(containsFailure(error, cleanup));
    return true;
  });
  assert.throws(() => lifetime.assertSourceCustody(), hasUnprovedSourceClosure);
  await assert.rejects(lifetime.close(), hasUnprovedSourceClosure);
  assert.equal(calls, 1);
  process.exit(0);
}
if (point === "lost lock" || point === "WAL failure") {
  const id = basename(pin).slice("stopped-store-".length, -".pin".length);
  const path = join(target, ".tracker", "data", "profiles", id, "state.db");
  const control = dirname(pin), wal = path + "-wal", lock = join(control, "stopped-store-" + id + ".lock");
  const volume = darwinWitness.volume;
  darwinWitness.volume = file => volume(file) + (file === path || file === wal ? 1n : 0n);
  let injected = false;
  const flush = darwinWitness.fcntl.bind(darwinWitness);
  darwinWitness.fcntl = (fd, command) => {
    if (injected || command !== 51 || !readFileSync(pin, "utf8").includes('"pending"')) return flush(fd, command);
    if (fstatSync(fd).ino !== lstatSync(point === "lost lock" ? control : wal).ino) return flush(fd, command);
    injected = true;
    if (point === "WAL failure") return -1;
    rmSync(lock);
    return flush(fd, command);
  };
  await assert.rejects(start());
  assert.equal(injected, true);
  const pending = z.looseObject({ value: z.looseObject({ current: z.looseObject({ generation: z.number() }),
    pending: z.looseObject({ generation: z.number() }) }) }).parse(JSON.parse(readFileSync(pin, "utf8"))).value;
  const db = new DatabaseSync(path, { readOnly: true });
  const expected = point === "lost lock" ? pending.current.generation : pending.pending.generation;
  assert.equal(db.prepare("SELECT authority_generation FROM database_states WHERE id=1").get()?.authority_generation, expected);
  db.close();
  await lifetime.close();
  process.exit(0);
}
const exec = Reflect.get(DatabaseSync.prototype, "exec");
DatabaseSync.prototype.exec = function (sql) {
  if (sql === "COMMIT" && readFileSync(pin, "utf8").includes('"pending"')) {
    if (point === "after commit") exec.call(this, sql);
    process.kill(process.pid, "SIGKILL");
  }
  exec.call(this, sql);
};
await start();
throw new Error("layout-commit-fault-missed");
