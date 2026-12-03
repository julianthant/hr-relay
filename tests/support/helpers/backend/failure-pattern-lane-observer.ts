import { appendFileSync } from "node:fs";
import { workerData } from "node:worker_threads";
import { z } from "zod";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { ReadLaneSliceSchema, readLaneSlices } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import "../../../../src/backend/app/composition/dashboard/read-lane-entry.js";

const { start } = z.object({ start: z.object({ path: z.string() }) }).parse(workerData);
let pages = 0, rows = 0;
// eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the original database receiver.
const readPage = AuthorityDatabase.prototype.readFailurePatternPage;
AuthorityDatabase.prototype.readFailurePatternPage = function (this: AuthorityDatabase, through, after) {
  pages++;
  const page = readPage.call(this, through, after);
  rows += page.rows.length;
  return page;
};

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
