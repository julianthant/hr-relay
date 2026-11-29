import { appendFileSync } from "node:fs";
import { workerData } from "node:worker_threads";
import { z } from "zod";
import { ReadLaneSliceSchema, readLaneSlices } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import "../../../../src/backend/app/composition/dashboard/read-lane-entry.js";

const { start } = z.object({ start: z.object({ path: z.string() }) }).parse(workerData);
const durations: number[] = [];
readLaneSlices.subscribe(message => {
  const slice = ReadLaneSliceSchema.parse(message);
  if (slice.read !== "assistant-failure-patterns") return;
  durations.push(slice.elapsedMs);
  if (slice.outcome === "yielded") return;
  appendFileSync(`${start.path}.failure-pattern-slices`, `${JSON.stringify({ outcome: slice.outcome, durations })}\n`);
  durations.length = 0;
});
