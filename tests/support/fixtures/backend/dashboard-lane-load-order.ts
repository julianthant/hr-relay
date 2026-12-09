import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";

export const LANE_LOAD_ORDER_ENTRY = new URL(import.meta.url);
export const LANE_LOAD_ORDER_SUFFIX = ".lane-load-order";
export const LANE_STARTUP_READ_SUFFIX = ".lane-startup-read";

if (workerData !== null) {
  const { start: { path } } = z.object({ start: z.object({ path: z.string().min(1) }) }).parse(workerData);
  let turns = 0;
  const turn = () => { turns += 1; setImmediate(turn).unref(); };
  setImmediate(turn).unref();
  registerHooks({ load(url, context, nextLoad) {
    const watched = /\/app\/(?:registries\/(task-registry)|composition\/dashboard\/(activity))\.[jt]s$/u.exec(url);
    if (watched !== null) appendFileSync(path + LANE_LOAD_ORDER_SUFFIX, `${watched[1] ?? watched[2] ?? ""} ${String(turns)}\n`);
    return nextLoad(url, context);
  } });
  await import("../../../../src/backend/app/composition/dashboard/read-lane-entry.js");
  const startupRead = path + LANE_STARTUP_READ_SUFFIX;
  if (existsSync(startupRead)) parentPort?.emit("message", JSON.parse(readFileSync(startupRead, "utf8")));
}
