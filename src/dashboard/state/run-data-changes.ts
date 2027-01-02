import type { DashboardDayWire } from "../../models/dashboard/projection.js";
import type { ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import type { MonthCountsState } from "../client/subscriptions/month-counts.js";
import { createKeptResults } from "./async-resource.js";

export interface RunDataRevision {
  readonly from: string;
  readonly to: string;
  version: number;
}

export const keptActivityRanges = createKeptResults<{
  readonly revision: RunDataRevision;
  readonly selection: ActivityPopulationSelection;
  readonly reset: number;
  readonly readVersion: number;
  readonly readAt: number;
  readonly lifetimeMs: number;
}>(16);

type ChangeListener = (touched: ReadonlySet<string>, version: number) => void;

type DayCounts = ReadonlyMap<string, number>;

export const HELD_MONTHS_LIMIT = 12;

interface Changes {
  seq: number;
  readonly months: Map<string, DayCounts>;
  readonly listeners: Set<ChangeListener>;
}
const changes = new WeakMap<object, Changes>();
const stateFor = (client: object): Changes => {
  let held = changes.get(client);
  if (held === undefined) { held = { seq: 0, months: new Map(), listeners: new Set() }; changes.set(client, held); }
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

function changedCountDays(held: DayCounts, counts: DayCounts): string[] {
  return [...new Set([...held.keys(), ...counts.keys()])].filter(day => held.get(day) !== counts.get(day));
}

function everyDayOf(month: string): string[] {
  const end = new Date(`${month}-01T00:00:00.000Z`);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return Array.from({ length: end.getUTCDate() }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`);
}

function holdMonthCounts(months: Map<string, DayCounts>, { day, monthCounts }: DashboardDayWire): string[] {
  const month = day.slice(0, 7);
  const counts = new Map<string, number>(monthCounts.map(row => [row.day, row.count]));
  const held = months.get(month);
  const first = months.size === 0;
  months.delete(month);
  months.set(month, counts);
  for (const oldest of months.keys()) {
    if (months.size <= HELD_MONTHS_LIMIT) break;
    months.delete(oldest);
  }
  if (held !== undefined) return changedCountDays(held, counts);
  return first ? [] : everyDayOf(month);
}

export function noteRunData(client: object, frame: DashboardDayWire, previous: DashboardDayWire | undefined, monthCounts: MonthCountsState): void {
  const state = stateFor(client);
  const touched = new Set<string>();
  if (previous === undefined || queueRunsChanged(previous.queueSurfaces, frame.queueSurfaces)) touched.add(frame.day);
  if (monthCounts === "ready") for (const day of holdMonthCounts(state.months, frame)) touched.add(day);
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
