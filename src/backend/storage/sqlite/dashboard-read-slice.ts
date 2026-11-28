import { systemClock } from "../../../rules/time/clock.js";

/** Leave time in the slice for the snapshot boundary and the next bounded operation. */
export function dashboardReadSlice(chunked = true) {
  let started = systemClock.monotonicMs();
  return function* check(): Generator<void, void, void> {
    if (chunked && systemClock.monotonicMs() - started >= 8) {
      yield;
      started = systemClock.monotonicMs();
    }
  };
}

/** Format one validated item at a time before joining the finished payload. */
export function* serializeDashboardRows<Row>(rows: readonly Row[], serialize: (row: Row) => string): Generator<void, string, void> {
  const check = dashboardReadSlice();
  const serialized: string[] = [];
  for (const row of rows) {
    serialized.push(serialize(row));
    yield* check();
  }
  return serialized.join(",");
}
