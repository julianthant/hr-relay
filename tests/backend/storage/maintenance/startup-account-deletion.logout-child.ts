export const failingStart = `
  import fs, { existsSync, readFileSync } from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import { basename, dirname, join } from "node:path";
  import { DatabaseSync } from "node:sqlite";
  import { initializeRegisteredPersonStores } from "./src/backend/app/composition/startup-person-stores.ts";
  import { acquireEntrypointAdmission } from "./src/backend/storage/admission/bootstrap-admission.ts";
  import { readAccountDeletionNotice } from "./src/backend/storage/maintenance/interrupted-account-deletion.ts";
  import { RuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
  import { AuthorityDatabase } from "./src/backend/storage/sqlite/authority-database.ts";
  const [root, logout, phase, statement, fault] = process.argv.slice(1);
  const exec = DatabaseSync.prototype.exec;
  const writers = new WeakSet();
  const sourcePath = profileId => join(dirname(logout), "..", "..", "profiles", profileId, "state.db");
  let hits = 0, commits = 0, rollbacks = 0, writer, faultedWriter;
  const full = () => Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });
  const changeFingerprint = fault === "rollback" || fault === "changed-after";
  if (changeFingerprint) {
    const resume = AuthorityDatabase.stopped.resumePendingLogout;
    AuthorityDatabase.stopped.resumePendingLogout = input => resume({ ...input, services: {
      ...input.services, recover(...args) {
        input.services.recover(...args);
        if (!writer?.isTransaction) throw new Error("missing logout transaction");
        writer.prepare("UPDATE database_states SET updated_at=? WHERE id=1").run("2030-01-01T00:00:00.000Z");
      },
    } });
  }
  if (fault === "ready" || fault === "intent") {
    const publication = join(root, ".tracker", "control", "profile-publication.json");
    const rename = fs.renameSync;
    fs.renameSync = (stage, target) => {
      if (String(target) === publication && existsSync(logout)) {
        const operation = JSON.parse(readFileSync(logout, "utf8"));
        const pending = JSON.parse(readFileSync(stage, "utf8"));
        const next = pending.operation?.operation;
        if (fault === "intent" && operation.kind === "logout" && operation.operationId + ".json" === basename(logout)
          && operation.settlement?.phase === "prepared" && pending.kind === "profile" && pending.operation?.kind === "write"
          && next?.kind === "logout" && next.operationId === operation.operationId && next.profileId === operation.profileId
          && next.sessionGeneration === operation.sessionGeneration && next.settlement?.phase === "commit-intent") {
          if (!writer?.isTransaction || writer.location() !== sourcePath(operation.profileId)) throw new Error("missing source transaction");
          faultedWriter = writer;
          hits += 1;
          throw full();
        }
        if (fault === "ready" && operation.kind === "logout" && operation.operationId + ".json" === basename(logout) && operation.settlement?.phase === "done"
          && pending.kind === "profile" && !Object.hasOwn(pending, "operation")
          && pending.document.profiles.some(row => row.profileId === operation.profileId && row.lifecycle === "ready")) {
          hits += 1;
          throw full();
        }
      }
      return rename(stage, target);
    };
    syncBuiltinESMExports();
  }
  DatabaseSync.prototype.exec = function (sql) {
    if ((phase !== "prepared" || fault === "intent") && sql === "BEGIN IMMEDIATE" && existsSync(logout)) {
      const operation = JSON.parse(readFileSync(logout, "utf8"));
      const result = exec.call(this, sql);
      if (this.location() === sourcePath(operation.profileId)) {
        if (changeFingerprint) writer = this;
        if (fault !== "intent") writers.add(this);
        else if (operation.settlement?.phase === "prepared") writer = this;
      }
      return result;
    }
    if (fault === "idle" && sql === "ROLLBACK" && this === faultedWriter) {
      if (!this.isTransaction) throw new Error("missing logout transaction");
      exec.call(this, sql);
      if (this.isTransaction !== false) throw new Error("logout transaction still active");
      rollbacks += 1;
      return;
    }
    if (fault === "intent") {
      if (this === writer && (sql === "COMMIT" || sql === "ROLLBACK")) {
        if (!this.isTransaction) throw new Error("missing logout transaction");
        exec.call(this, sql);
        if (this.isTransaction !== false) throw new Error("logout transaction still active");
        if (sql === "COMMIT") commits += 1;
        else if (this === faultedWriter) rollbacks += 1;
        writer = undefined;
        return;
      }
      return exec.call(this, sql);
    }
    const candidate = sql === statement && (phase === "prepared" || writers.has(this) && this.isTransaction);
    const intent = candidate && existsSync(logout) ? JSON.parse(readFileSync(logout, "utf8")) : undefined;
    const current = intent?.settlement?.phase;
    if (current === phase || fault === "ready" && current === "commit-intent") {
      if (fault !== "ready") hits += 1;
      if (fault === "idle") faultedWriter = this;
      if (fault === "unproved") exec.call(this, "ROLLBACK");
      if (fault === "after" || fault === "changed-after" || fault === "ready") {
        if (sql !== "COMMIT" || intent.operationId + ".json" !== basename(logout) || this.location() !== sourcePath(intent.profileId)) {
          throw new Error("unexpected logout intent");
        }
        exec.call(this, sql);
        if (this.isTransaction !== false) throw new Error("logout transaction still active");
        writers.delete(this);
        commits += 1;
        if (fault === "ready") return;
      }
      throw full();
    }
    if (sql === "COMMIT" || sql === "ROLLBACK") writers.delete(this);
    return exec.call(this, sql);
  };
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  let result = "opened";
  try { await initializeRegisteredPersonStores(root, lifetime, { primaryDisplay: null }); }
  catch (error) { result = String(error.code); }
  if ((fault === "idle" || fault === "rollback") && result === "opened" && (existsSync(logout) || existsSync(join(root, ".tracker", "control", "account-deletion.json")))) {
    throw new Error("withdrawal incomplete");
  }
  if ((fault === "idle" || fault === "intent" || fault === "rollback") && result === "opened") {
    const notice = readAccountDeletionNotice(join(root, ".tracker", "control"));
    const machine = acquireEntrypointAdmission(root, "exclusive", lifetime);
    try { machine.profiles.admitProfile(notice.profileId).release(); }
    finally { machine.release(); }
  }
  console.log(JSON.stringify({ result, hits, commits, rollbacks }));
  setInterval(() => {}, 1_000);
`;
