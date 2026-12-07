import { appendFileSync } from "node:fs";
import { workerData } from "node:worker_threads";
import { z } from "zod";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { ReadLaneSliceSchema, readLaneSlices } from "../../../../src/backend/storage/sqlite/dashboard-read-protocol.js";

const { start } = z.object({ start: z.object({ path: z.string() }) }).parse(workerData);
let pages = 0, rows = 0;
function observePages(dashboard: AuthorityDatabase["dashboard"]): void {
  const readPage = dashboard.readFailurePatternPage;
  const observed: typeof readPage = (through, after) => {
    pages++;
    const page = readPage(through, after);
    rows += page.rows.length;
    return page;
  };
  Object.defineProperty(dashboard, "readFailurePatternPage", { value: observed });
}

const openLane = AuthorityDatabase.stopped.openReadLaneNative;
const observedOpen: typeof openLane = (...input) => {
  const native = openLane(...input);
  observePages(native.dashboard);
  const readHistory = native.history.readLaneHistory;
  const observedHistory: typeof readHistory = archive => {
    const history = readHistory(archive);
    if (history !== native) observePages(history.dashboard);
    return history;
  };
  Object.defineProperty(native.history, "readLaneHistory", { value: observedHistory });
  return native;
};
Object.defineProperty(AuthorityDatabase.stopped, "openReadLaneNative", { value: observedOpen });

const slices: { elapsedMs: number; pages: number; rows: number }[] = [];
readLaneSlices.subscribe(message => {
  const slice = ReadLaneSliceSchema.parse(message);
  if (slice.read !== "assistant-failure-patterns") return;
  slices.push({ elapsedMs: slice.elapsedMs, pages, rows });
  pages = 0;
  rows = 0;
  if (slice.outcome === "yielded") return;
  appendFileSync(`${start.path}.failure-pattern-slices`, `${JSON.stringify({ outcome: slice.outcome, slices })}\n`);
  slices.length = 0;
});

await import("../../../../src/backend/app/composition/dashboard/read-lane-entry.js");
