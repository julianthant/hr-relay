import { z } from "zod";
import { activityLaneRead } from "../../../../src/backend/app/composition/dashboard/activity.js";
import { searchDocumentRead } from "../../../../src/backend/app/composition/dashboard/shell.js";
import { defineLaneRead, type LaneReadContext } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { runReadLaneWorker } from "../../../../src/backend/storage/sqlite/dashboard-read-lane-worker.js";

function* holdFirstSlice<Result>(context: LaneReadContext, chunks: Generator<void, Result, void>): Generator<void, Result, void> {
  const first = chunks.next();
  if (first.done) throw new Error("expected a background continuation");
  const gate = new Int32Array(z.instanceof(SharedArrayBuffer).parse(context.processFacts));
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  if (Atomics.wait(gate, 0, 1, 10_000) === "timed-out") throw new Error("fixture slice not released");
  yield;
  return yield* chunks;
}

export const heldSearchDocumentRead = defineLaneRead(import.meta.url, "held-search-document", {
  ...searchDocumentRead, processFacts: true,
  chunks: (context, args) => holdFirstSlice(context, searchDocumentRead.chunks(context, args)),
});

export const heldActivityRead = defineLaneRead(import.meta.url, "held-activity", {
  ...activityLaneRead, processFacts: true,
  chunks: (context, args) => holdFirstSlice(context, activityLaneRead.chunks(context, args)),
});

export function sliceBarrier() {
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  return {
    options: { processFacts: { revision: 0, facts: gate.buffer } },
    async started() {
      const held = Atomics.waitAsync(gate, 0, 0, 10_000);
      if (held.async) await held.value;
      if (Atomics.load(gate, 0) !== 1) throw new Error("fixture slice not started");
    },
    release() {
      Atomics.store(gate, 0, 2);
      Atomics.notify(gate, 0);
    },
  };
}

export const DASHBOARD_SLICE_READS_ENTRY = new URL(import.meta.url);
runReadLaneWorker();
