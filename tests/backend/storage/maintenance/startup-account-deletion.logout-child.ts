export const failingStart = `
  import fs, { existsSync, readFileSync } from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import { basename, dirname, join } from "node:path";
  import { DatabaseSync } from "node:sqlite";
  import { initializeRegisteredPersonStores } from "./src/backend/app/composition/startup-person-stores.ts";
  import { RuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
  const [root, logout, phase, statement, fault] = process.argv.slice(1);
  const exec = DatabaseSync.prototype.exec;
  const writers = new WeakSet();
  let hits = 0, commits = 0;
  const full = () => Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });
  if (fault === "ready") {
    const publication = join(root, ".tracker", "control", "profile-publication.json");
    const rename = fs.renameSync;
    fs.renameSync = (stage, target) => {
      if (String(target) === publication && existsSync(logout)) {
        const operation = JSON.parse(readFileSync(logout, "utf8"));
        const pending = JSON.parse(readFileSync(stage, "utf8"));
        if (operation.kind === "logout" && operation.operationId + ".json" === basename(logout) && operation.settlement?.phase === "done"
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
    if (phase !== "prepared" && sql === "BEGIN IMMEDIATE" && existsSync(logout)) {
      const { profileId } = JSON.parse(readFileSync(logout, "utf8"));
      const source = join(dirname(logout), "..", "..", "profiles", profileId, "state.db");
      const result = exec.call(this, sql);
      if (this.location() === source) writers.add(this);
      return result;
    }
    const candidate = sql === statement && (phase === "prepared" || writers.has(this) && this.isTransaction);
    const intent = candidate && existsSync(logout) ? JSON.parse(readFileSync(logout, "utf8")) : undefined;
    const current = intent?.settlement?.phase;
    if (current === phase || fault === "ready" && current === "commit-intent") {
      if (fault !== "ready") hits += 1;
      if (fault === "after" || fault === "ready") {
        const source = join(dirname(logout), "..", "..", "profiles", intent.profileId, "state.db");
        if (sql !== "COMMIT" || intent.operationId + ".json" !== basename(logout) || this.location() !== source) {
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
  console.log(JSON.stringify({ result, hits, commits }));
  setInterval(() => {}, 1_000);
`;
