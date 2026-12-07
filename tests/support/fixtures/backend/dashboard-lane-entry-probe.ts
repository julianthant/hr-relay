import fs, { appendFileSync, existsSync, readFileSync, type Stats } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { workerData } from "node:worker_threads";
import { z } from "zod";

const { start: { path } } = z.object({ start: z.object({ path: z.string().min(1) }) }).parse(workerData);

const lstat = fs.lstatSync;
fs.lstatSync = ((file: string, options?: object) => {
  const status = Reflect.apply(lstat, fs, [file, options]) as Stats | undefined;
  if (file !== path || status === undefined || !existsSync(`${path}.probe-swap`)) return status;
  return Object.assign(Object.create(Object.getPrototypeOf(status) as object) as Stats, status, { ino: status.ino + 1 });
}) as typeof fs.lstatSync;
syncBuiltinESMExports();

const used = new Set<DatabaseSync>();
const prepare = Reflect.get(DatabaseSync.prototype, "prepare") as DatabaseSync["prepare"];
DatabaseSync.prototype.prepare = function (this: DatabaseSync, ...args) {
  used.add(this);
  return Reflect.apply(prepare, this, args) as ReturnType<DatabaseSync["prepare"]>;
};

if (readFileSync(`${path}.probe-entry`, "utf8") === "composed") await import("../../../../src/backend/app/composition/dashboard/read-lane-entry.js");
else await import("../../../../src/backend/storage/sqlite/dashboard-read-lane.js");

for (const database of [...used].filter(handle => handle.isOpen)) {
  let refused: string | null = null;
  database.exec("SAVEPOINT relay_probe");
  try { database.exec("PRAGMA query_only = OFF; CREATE TABLE main.relay_probe (value INTEGER)"); }
  catch (error) { refused = error instanceof Error ? error.message : String(error); }
  finally { database.exec("ROLLBACK TO relay_probe; RELEASE relay_probe"); }
  appendFileSync(`${path}.probe-writes`, `${JSON.stringify({ location: database.location(), refused })}\n`);
}
