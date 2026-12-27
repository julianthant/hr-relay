import assert from "node:assert/strict";
import { fstatSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { darwinWitness } from "../../../src/backend/storage/private-path.js";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { prepareApplicationDataWorkspace } from "../../../src/backend/app/composition/startup-person-stores.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { withVerifiedBackupCopy } from "../../../src/backend/storage/sqlite/verified-backup-copy.js";
import { hasUnprovedSourceClosure } from "../../../src/backend/storage/source-closure.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";

const [point, workspace, target, pin] = z.tuple([z.enum(["before commit", "after commit", "close", "lost lock", "WAL failure"]), z.string(), z.string(), z.string()]).parse(process.argv.slice(2));
const lifetime = await RuntimeLifetimeLock.acquire(0);
const start = () => prepareApplicationDataWorkspace(workspace, target, lifetime, { hostFacts: { primaryDisplay: null } });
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
  AuthorityDatabase.prototype.withAuthorityTransaction = () => { throw new Error("layout-primary-fault"); };
  const close = AuthorityDatabase.prototype.close;
  AuthorityDatabase.prototype.close = function () {
    calls++;
    close.call(this);
    throw new Error("layout-close-fault");
  };
  await assert.rejects(start(), hasUnprovedSourceClosure);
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
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  if (sql === "COMMIT" && readFileSync(pin, "utf8").includes('"pending"')) {
    if (point === "after commit") exec.call(this, sql);
    process.kill(process.pid, "SIGKILL");
  }
  exec.call(this, sql);
};
await start();
throw new Error("layout-commit-fault-missed");
