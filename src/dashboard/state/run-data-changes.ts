import type { DashboardDayWire } from "../../models/dashboard/projection.js";
import type { ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import type { MonthCountsState } from "../client/subscriptions/month-counts.js";
import { createKeptResults } from "./async-resource.js";

export interface RunDataRevision {
  readonly from: string;
  readonly to: string;
  version: number;
}

export const expiredOpeningReads = new WeakMap<Error, WeakSet<RunDataRevision>>();

export function rememberOpeningExpiry(revision: RunDataRevision, error: unknown): void {
  if (error instanceof Error) expiredOpeningReads.get(error)?.add(revision);
}

export const keptActivityRanges = createKeptResults<{
  readonly revision: RunDataRevision;
  readonly selection: ActivityPopulationSelection;
  readonly readVersion: number;
  readonly readAt: number;
  readonly lifetimeMs: number;
}>(16);

type ChangeListener = (revise: (revision: RunDataRevision) => boolean) => void;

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

function changedCountDays(held: ReadonlyMap<string, number>, counts: ReadonlyMap<string, number>): string[] {
  return [...new Set([...held.keys(), ...counts.keys()])].filter(day => held.get(day) !== counts.get(day));
}

export function noteRunData(client: object, frame: DashboardDayWire, previous: DashboardDayWire | WeakSet<RunDataRevision> | undefined, monthCounts: MonthCountsState): void {
  const state = stateFor(client);
  const touched = new Set<string>();
  if (monthCounts === "ready") {
    const counts = new Map<string, number>(frame.monthCounts.map(row => [row.day, row.count]));
    if (state.counts !== undefined) for (const day of changedCountDays(state.counts, counts)) touched.add(day);
    state.counts = counts;
  }
  const baseline = previous instanceof WeakSet ? { expired: previous, counts: new Set(touched) } : undefined;
  if (previous === undefined || previous instanceof WeakSet || queueRunsChanged(previous.queueSurfaces, frame.queueSurfaces)) touched.add(frame.day);
  if (touched.size === 0) return;
  const version = ++state.seq;
  const revise = (revision: RunDataRevision) => reviseRange(revision, baseline?.expired.has(revision) ? baseline.counts : touched, version);
  keptActivityRanges.forEach(client, ({ value }) => { revise(value.revision); });
  for (const listener of [...state.listeners]) listener(revise);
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
  const listener: ChangeListener = revise => { if (revise(revision)) notify(); };
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
