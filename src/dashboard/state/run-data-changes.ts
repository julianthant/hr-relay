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

type DayCounts = ReadonlyMap<string, number>;

type ReportDays = Readonly<{ from: string; to: string }>;

type DayTotals = ReportDays & Readonly<{ days: readonly Readonly<{ day: string; runs: number }>[] }>;

interface OpenRead extends RunDataRevision {
  firstVisit?: string;
}

interface Reader {
  readonly revision: RunDataRevision;
  readonly notify: () => void;
  readonly totals?: () => DayTotals | undefined;
}

export const HELD_MONTHS_LIMIT = 12;

interface Changes {
  seq: number;
  countsDeferred?: boolean;
  watchedMonth?: string | undefined;
  readonly months: Map<string, DayCounts | undefined>;
  readonly reading: Set<OpenRead>;
  readonly readers: Set<Reader>;
}
const changes = new WeakMap<object, Changes>();
const stateFor = (client: object): Changes => {
  let held = changes.get(client);
  if (held === undefined) {
    held = { seq: 0, months: new Map(), reading: new Set(), readers: new Set() };
    changes.set(client, held);
  }
  return held;
};
const monthOf = (day: string): string => day.slice(0, 7);
const includesMonth = ({ from, to }: ReportDays, month: string): boolean => month >= monthOf(from) && month <= monthOf(to);

function forgetUnwatchedCounts({ watchedMonth, months }: Changes, range: ReportDays): void {
  for (const month of months.keys()) {
    if (month !== watchedMonth && includesMonth(range, month)) months.set(month, undefined);
  }
}

export function followRunMonth(client: object, day: string): void {
  const state = stateFor(client);
  if (state.watchedMonth === undefined || state.watchedMonth === monthOf(day)) return;
  state.watchedMonth = undefined;
  for (const range of state.reading) forgetUnwatchedCounts(state, range);
}

export function trackRunDataRead<Value>(client: object, { from, to }: ReportDays, read: Promise<Value>, totalsOf: (value: Value) => DayTotals): Promise<Value> {
  const state = stateFor(client);
  const range: OpenRead = { from, to, version: 0 };
  state.reading.add(range);
  forgetUnwatchedCounts(state, range);
  void read.then(value => {
    state.reading.delete(range);
    const { firstVisit, version } = range;
    const counts = firstVisit === undefined ? undefined : state.months.get(firstVisit);
    if (firstVisit === undefined || counts === undefined || version > 0) return;
    touchDays(client, state, new Set(differingDays(totalsOf(value), firstVisit, counts)));
  }, () => { state.reading.delete(range); });
  return read;
}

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

function differingDays({ from, to, days }: DayTotals, month: string, counts: DayCounts): string[] {
  const reported = new Map<string, number>(days.map(row => [row.day, row.runs]));
  return changedCountDays(reported, counts).filter(day => monthOf(day) === month && day >= from && day <= to
    && (reported.get(day) ?? 0) !== (counts.get(day) ?? 0));
}

function firstVisitDays(client: object, state: Changes, month: string, counts: DayCounts): string[] {
  const opening = state.months.size === 1;
  if (opening && !state.countsDeferred) return [];
  for (const range of state.reading) {
    if (includesMonth(range, month)) range.firstVisit = month;
  }
  const days = new Set<string>(opening ? [] : counts.keys());
  const compare = (report: DayTotals | undefined) => {
    if (report !== undefined) for (const day of differingDays(report, month, counts)) days.add(day);
  };
  keptActivityRanges.forEach(client, ({ value }) => compare(value.selection.report));
  for (const { totals } of state.readers) compare(totals?.());
  return [...days];
}

function holdMonthCounts(client: object, state: Changes, { day, monthCounts }: DashboardDayWire): string[] {
  const { months } = state;
  const month = monthOf(day);
  const counts = new Map<string, number>(monthCounts.map(row => [row.day, row.count]));
  const held = months.get(month);
  const visited = months.has(month);
  state.watchedMonth = month;
  months.delete(month);
  months.set(month, counts);
  if (held !== undefined) return changedCountDays(held, counts);
  if (months.size > HELD_MONTHS_LIMIT) {
    for (const oldest of months.keys()) {
      months.delete(oldest);
      break;
    }
    return everyDayOf(month);
  }
  if (visited) return everyDayOf(month);
  return firstVisitDays(client, state, month, counts);
}

export function noteRunData(client: object, frame: DashboardDayWire, previous: DashboardDayWire | undefined, monthCounts: MonthCountsState): void {
  const state = stateFor(client);
  const touched = new Set<string>();
  followRunMonth(client, frame.day);
  if (previous === undefined || queueRunsChanged(previous.queueSurfaces, frame.queueSurfaces)) touched.add(frame.day);
  if (monthCounts === "pending") state.countsDeferred = true;
  if (monthCounts === "ready") for (const day of holdMonthCounts(client, state, frame)) touched.add(day);
  touchDays(client, state, touched);
}

function touchDays(client: object, state: Changes, touched: ReadonlySet<string>): void {
  if (touched.size === 0) return;
  const version = ++state.seq;
  for (const range of state.reading) reviseRange(range, touched, version);
  keptActivityRanges.forEach(client, ({ value }) => { reviseRange(value.revision, touched, version); });
  for (const { revision, notify } of [...state.readers]) if (reviseRange(revision, touched, version)) notify();
}

function reviseRange(revision: RunDataRevision, touched: ReadonlySet<string>, version: number): boolean {
  for (const day of touched) {
    if (day < revision.from || day > revision.to) continue;
    revision.version = version;
    return true;
  }
  return false;
}

export function subscribeRunData(client: object, revision: RunDataRevision, notify: () => void, totals?: Reader["totals"]): () => void {
  const { readers } = stateFor(client);
  const reader = { revision, notify, totals };
  readers.add(reader);
  return () => { readers.delete(reader); };
}
