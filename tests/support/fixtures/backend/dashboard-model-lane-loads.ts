import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { workerData } from "node:worker_threads";
import { z } from "zod";

export const MODEL_LANE_LOADS_ENTRY = new URL(import.meta.url);
export const MODEL_LANE_LOADS_SUFFIX = ".model-lane-loads";

if (workerData !== null) {
  const { start: { path, lane } } = z.object({ start: z.object({ path: z.string().min(1), lane: z.string() }) }).parse(workerData);
  if (lane === "model") registerHooks({ load(url, context, nextLoad) {
    const source = /\/(src\/.+)\.[jt]sx?$/u.exec(url);
    if (source !== null) appendFileSync(path + MODEL_LANE_LOADS_SUFFIX, `${source[1]}\n`);
    return nextLoad(url, context);
  } });
  await import("../../../../src/backend/app/composition/dashboard/read-lane-entry.js");
}
