import { writeFileSync } from "node:fs";
import { workerData } from "node:worker_threads";
import { z } from "zod";
import { laneAwaited } from "./dashboard-lane-awaited.js";
import { LANE_EVALUATING_SUFFIX } from "./dashboard-lane-lazy-entry.js";

const LANE_EVALUATION_MS = 10_000;

const { start: { path } } = z.object({ start: z.object({ path: z.string().min(1) }) }).parse(workerData);
writeFileSync(path + LANE_EVALUATING_SUFFIX, String(laneAwaited));
const evaluatedAt = performance.now() + LANE_EVALUATION_MS;
while (performance.now() < evaluatedAt);
