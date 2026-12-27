import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { prepareApplicationDataWorkspace } from "../../../src/backend/app/composition/startup-person-stores.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { hasUnprovedSourceClosure } from "../../../src/backend/storage/source-closure.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";

const [point, workspace, target, pin] = z.tuple([z.enum(["before commit", "after commit", "close"]), z.string(), z.string(), z.string()]).parse(process.argv.slice(2));
const lifetime = await RuntimeLifetimeLock.acquire(0);
const start = () => prepareApplicationDataWorkspace(workspace, target, lifetime, { hostFacts: { primaryDisplay: null } });
if (point === "close") {
  let calls = 0;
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
