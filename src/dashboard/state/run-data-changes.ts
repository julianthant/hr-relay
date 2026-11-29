import type { DashboardDayWire } from "../../models/dashboard/projection.js";
import type { ActivityPopulationSelection } from "../../models/dashboard/activity-population.js";
import { createKeptResults } from "./async-resource.js";

export interface RunDataRevision {
  readonly from: string;
  readonly to: string;
  version: number;
}

/** A report's revision lives in the same entry as its payload. */
export const keptActivityRanges = createKeptResults<{
  readonly revision: RunDataRevision;
  readonly selection: ActivityPopulationSelection;
  readonly readVersion: number;
  readonly readAt: number;
  readonly lifetimeMs: number;
}>(16);

type ChangeListener = (touched: ReadonlySet<string>, version: number) => void;

interface Changes {
  seq: number;
  counts: Map<string, number> | undefined;
  readonly listeners: Set<ChangeListener>;
}
const changes = new WeakMap<object, Changes>();
const stateFor = (client: object): Changes => {
  let held = changes.get(client);
  if (held === undefined) { held = { seq: 0, counts: undefined, listeners: new Set() }; changes.set(client, held); }
  return held;
};

type QueueRows = DashboardDayWire["queueSurfaces"];
function queueRunsChanged(before: QueueRows, next: QueueRows): boolean {
  if (before === next) return false;
  if (before.length !== next.length) return true;
  for (const [index, row] of next.entries()) {
    const previous = before[index];
    if (previous.runId !== row.runId) {
      const previousById = new Map(before.map(item => [item.runId, item]));
      return next.some(item => {
        const held = previousById.get(item.runId);
        return held === undefined || held.status !== item.status || held.attempt !== item.attempt;
      });
    }
    if (previous.status !== row.status || previous.attempt !== row.attempt) return true;
  }
  return false;
}

/** Records which days' runs moved, from the day frames the dashboard already streams.
 * shortcut: only the streamed day and month signals; assistant counts are not seen, and a report's 15-minute token expiry bounds the rest. */
export function noteRunData(client: object, frame: DashboardDayWire, previous?: DashboardDayWire): void {
  const state = stateFor(client);
  const touched = new Set<string>();
  // A kept Activity report can outlive its Queue frame, so a missing frame cannot establish freshness.
  if (previous === undefined || queueRunsChanged(previous.queueSurfaces, frame.queueSurfaces)) touched.add(frame.day);
  const counts = new Map<string, number>(frame.monthCounts.map(row => [row.day, row.count]));
  if (state.counts !== undefined) for (const day of new Set([...state.counts.keys(), ...counts.keys()])) if (state.counts.get(day) !== counts.get(day)) touched.add(day);
  state.counts = counts;
  if (touched.size === 0) return;
  const version = ++state.seq;
  keptActivityRanges.forEach(client, ({ value }) => { reviseRange(value.revision, touched, version); });
  for (const listener of [...state.listeners]) listener(touched, version);
}

function reviseRange(revision: RunDataRevision, touched: ReadonlySet<string>, version: number): boolean {
  for (const day of touched) {
    if (day < revision.from || day > revision.to) continue;
    revision.version = version;
    return true;
  }
  return false;
}

export function subscribeRunData(client: object, revision: RunDataRevision, notify: () => void): () => void {
  const { listeners } = stateFor(client);
  const listener: ChangeListener = (touched, version) => { if (reviseRange(revision, touched, version)) notify(); };
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
