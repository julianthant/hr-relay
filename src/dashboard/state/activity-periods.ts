import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { systemClock } from "../../rules/time/clock.js";
import type { DashboardClient } from "../client/index.js";
import type { ActivityDateRange } from "../surfaces/activity/activity-model.js";
import { dashboardVisible, subscribeDashboardVisibility } from "./served-clock.js";
import { keptActivityRanges, subscribeRunData, trackRunDataRead } from "./run-data-changes.js";
import { useSettingsRead, type RetainedRead, type SettingsReadInvalidation } from "./settings-read-model.js";
import type { ActivityRange } from "./activity-wiring-adapter.js";
import type { ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import type { ActivityViewState } from "../surfaces/activity/activity-view-model.js";
import { activityFailureText } from "./activity-browse.js";
import { projectActivityPopulation, projectAssistantUsage } from "./activity-population.js";

export type PeriodRequest = ActivityDateRange & { refusal?: string; waiting?: boolean; attempt: number };
export type Slot = PeriodRequest & { enabled: boolean };
const key = (range: ActivityDateRange) => range.from + ":" + range.to;
const inactive = { from: "", to: "", enabled: false, attempt: 0 };

export function awaitsOpeningDay(range: ActivityDateRange, day?: string): boolean {
  return day !== undefined && range.from <= day && day <= range.to;
}

function activeKey(range?: PeriodRequest) {
  return range && !range.waiting && !range.refusal ? key(range) : "";
}

export function useSlots(primary: Slot, periods?: { workflows: PeriodRequest; assistant: PeriodRequest }) {
  const [previous, setPrevious] = useState(["", ""]);
  const workflows = periods ? { ...periods.workflows, enabled: !!activeKey(periods.workflows) } : primary;
  const needed = new Map<string, Slot>();
  for (const range of [primary, workflows]) {
    if (range.enabled) needed.set(key(range), range);
  }
  const assistant = activeKey(periods?.assistant);
  const keys = previous.map(value => needed.has(value) ? value : "");
  for (const value of needed.keys()) {
    if (!keys.includes(value)) keys[keys.indexOf("")] = value;
  }
  if (keys.some((value, index) => value !== previous[index])) setPrevious(keys);
  const slot = (index: number) => needed.get(keys[index]) ?? inactive;
  const index = (range: Slot) => range.enabled ? keys.indexOf(key(range)) : keys.indexOf("");
  return { first: slot(0), second: slot(1), primary: index(primary), workflows: index(workflows), assistant: keys.indexOf(assistant) };
}

export type ActivityClient = Partial<Pick<DashboardClient, "activityReport">> & Pick<DashboardClient,
  "activityPopulation" | "readActivityPopulation" | "exportActivityPopulationCsv" | "dashboardDay" | "runDetail" | "runSection" | "artifactUrl">;
const unavailableActivityClient = {};
export function useActivityRead<Value>(client: ActivityClient | undefined, name: string, invalidation: SettingsReadInvalidation) {
  const resource = useSettingsRead<Value>(client ?? unavailableActivityClient, name, { invalidation });
  return { resource, read: useSyncExternalStore(resource.subscribe, resource.snapshot, resource.snapshot), reset: resource.stale() };
}
type KeptPopulation = NonNullable<ReturnType<typeof keptActivityRanges.get>>["value"];
export function freshPopulation(kept: KeptPopulation | undefined, version: number, reset: number): kept is KeptPopulation {
  return kept !== undefined && kept.reset === reset && kept.readVersion === version && systemClock.monotonicMs() - kept.readAt < kept.lifetimeMs;
}

type PopulationRequest = ActivityDateRange & { enabled: boolean; client: ActivityClient | undefined };

export function usePopulationRead(request: PopulationRequest, owner: readonly unknown[]) {
  const { client, enabled, from, to } = request;
  const rangeKey = key(request);
  const { resource, read, reset } = useActivityRead<ActivityPopulationSelection>(client, "activity:" + rangeKey, "retain-deferred");
  const { revision, stale } = useMemo(() => {
    const kept = enabled && client ? keptActivityRanges.get(client, owner, rangeKey)?.value : undefined;
    const revision = kept?.revision ?? { from, to, version: 0 };
    const retained = resource.snapshot();
    const ready = retained.state === "loaded" && freshPopulation(kept, revision.version, resource.stale()) && kept.selection === retained.value;
    return { revision, stale: ready ? undefined : retained };
  }, [client, enabled, owner, rangeKey, from, to, resource]);
  const withheld = stale?.value && (stale === read || read.state !== "loaded" && read.value === stale.value);
  const base = withheld && read.state !== "failed"
    ? { state: "loading" as const, value: undefined, refusal: read.state === "loading" ? read.refusal : undefined } : read;
  return { resource, base, reset, rangeKey, revision, withheld: !!withheld, selection: enabled ? read.value : undefined };
}

function isRefused(read: RetainedRead<unknown>) {
  return read.state === "failed" || read.state === "loading" && !!read.refusal;
}

function assistantSummary(report: ActivityPopulationSelection["report"]) {
  return { assistant: projectAssistantUsage(report), totals: { from: report.from, to: report.to, days: report.days.map(({ day, runs }) => ({ day, runs })) } };
}

function useSummary(client: ActivityClient | undefined, range: PeriodRequest | undefined, openingDay?: string) {
  const { from, to, attempt } = range ?? inactive;
  const active = range ? client : undefined;
  const resource = useSettingsRead<ReturnType<typeof assistantSummary>>(client ?? unavailableActivityClient, "activity-usage:" + key(range ?? inactive), { invalidation: "retain-deferred" });
  const subscribe = useCallback((notify: () => void) => {
    const unsubscribe = resource.subscribe(notify);
    return () => {
      unsubscribe();
      resource.reset();
    };
  }, [resource]);
  const reset = resource.stale();
  const shown = useSyncExternalStore(subscribeDashboardVisibility, dashboardVisible, dashboardVisible);
  const revision = useMemo(() => ({ from, to, version: 0, attempt }), [from, to, attempt]);
  const ready = shown && !awaitsOpeningDay(revision, openingDay);
  const listen = useCallback((notify: () => void) => {
    if (!active?.activityReport) return () => undefined;
    const stop = subscribeRunData(active, revision, () => {
      resource.invalidate();
      notify();
    }, () => {
      const held = resource.snapshot();
      return held.state === "loaded" ? held.value.totals : undefined;
    });
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && dashboardVisible() && resource.stale() === reset;
    if (ready && resource.snapshot().state !== "loaded") queueMicrotask(() => {
      if (!current() || !active.activityReport) return;
      const report = active.activityReport;
      void trackRunDataRead(active, revision, resource.read(async signal => assistantSummary(await report(revision.from, revision.to, signal)),
        "DASHBOARD_READ_FAILED", undefined, { signal: controller.signal, current }), ({ totals }) => totals).then(() => undefined, () => resource.snapshot());
    });
    return () => {
      controller.abort();
      stop();
    };
  }, [active, resource, revision, reset, ready]);
  const read = useSyncExternalStore(subscribe, resource.snapshot, resource.snapshot);
  useSyncExternalStore(listen, resource.stale, resource.stale);
  const failed = !active?.activityReport || isRefused(read);
  return { failed, reading: !failed && read.state !== "loaded", owner: resource, assistant: failed ? undefined : read.value?.assistant };
}

export function useAssistantUsage(client: ActivityClient | undefined, range?: PeriodRequest, population?: ActivityRange, openingDay?: string) {
  const shared = population?.request.enabled ? population : undefined;
  const separate = !shared && activeKey(range) ? range : undefined;
  const summary = useSummary(client, separate, openingDay);
  const result = shared ? {
    failed: !client || !!shared.refusal, reading: populationReading(shared), owner: shared.resource,
    assistant: shared.selection && !shared.withheld && !shared.refusal ? projectAssistantUsage(shared.selection.report) : undefined,
  } : summary;
  return { ...result, usage: range && result.assistant ? { range, assistant: result.assistant } : undefined };
}

function populationReading(range: ActivityRange) {
  return range.request.enabled && !!range.request.client && (range.base.state === "idle" || range.base.state === "loading");
}

function canHold(range: ActivityRange, owner?: ActivityRange["owner"]) {
  return range.request.enabled && !range.refusal && owner?.every((part, index) => part === range.owner[index]);
}

export function useReportData(range: ActivityRange, history: ActivityPopulationSelection | undefined, summary: boolean, hideHistory?: boolean) {
  const [last, setLast] = useState<{ owner: ActivityRange["owner"]; selection: ActivityPopulationSelection }>();
  const current = history ?? range.selection;
  const held = summary && canHold(range, last?.owner) ? last : undefined;
  const settled = summary && range.base.state === "loaded" ? current : undefined;
  const next = settled && settled !== held?.selection ? { owner: range.owner, selection: settled } : held;
  if (next !== last) setLast(next);
  const displayed = current ?? held?.selection;
  const projected = useMemo(() => displayed && projectActivityPopulation(displayed), [displayed]);
  const data = activityData(range, projected, summary);
  const screenData = range.withheld || hideHistory ? activityData(range, undefined, summary) : data;
  return { data, screenData, owner: range.resource, reading: populationReading(range), blocked: range.base.state !== "loaded" };
}
function activityData(range: ActivityRange, projected: ReturnType<typeof projectActivityPopulation> | undefined, summary: boolean): ActivityViewState {
  const { refusal, request: { client, enabled } } = range;
  if (!enabled || client === undefined) return { state: "unavailable", reason: ERROR_CATALOG.DASHBOARD_READ_FAILED.text };
  if (projected === undefined && refusal !== undefined) return { state: "unavailable", reason: activityFailureText(refusal.error) };
  return projected === undefined ? { state: "loading" } : {
    state: "loaded", report: projected, ...(summary && refusal !== undefined ? { populationRefusal: activityFailureText(refusal.error) } : {}) };
}

export function browseToken({ base, selection }: ActivityRange) {
  const source = base.state === "loaded" ? base.source : undefined;
  if (source && "browseToken" in source && typeof source.browseToken === "string") return source.browseToken;
  return selection?.snapshot.token;
}

export function retainPopulation(client: ActivityClient, { owner, rangeKey }: Pick<ActivityRange, "owner" | "rangeKey">,
  previous: ActivityPopulationSelection, replacement?: ActivityPopulationSelection): void {
  const entry = keptActivityRanges.get(client, owner, rangeKey);
  if (entry === undefined || entry.value.selection !== previous) return;
  const value = replacement === undefined ? { ...entry.value, readAt: -Infinity } : { ...entry.value, selection: replacement };
  keptActivityRanges.keep(client, owner, rangeKey, { ...entry, value });
}
