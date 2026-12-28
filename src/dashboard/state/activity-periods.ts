import { useCallback, useContext, useMemo, useState, useSyncExternalStore } from "react";
import type { ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import type { ActivityDateRange } from "../surfaces/activity/activity-model.js";
import type { AnalyticsData } from "../surfaces/activity/analytics-model.js";
import type { ActivityClient } from "./activity-wiring-adapter.js";
import type { ActivityViewState } from "../surfaces/activity/activity-view-model.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import { activityFailureText } from "./activity-browse.js";
import { systemClock } from "../../rules/time/clock.js";
import { ServedClockContext } from "./served-clock.js";
import { keptActivityRanges, rememberOpeningExpiry, subscribeRunData } from "./run-data-changes.js";
import { useSettingsRead, type RetainedRead, type SettingsRead } from "./settings-read-model.js";
import { projectActivityPopulation, projectAssistantUsage } from "./activity-population.js";

export type PeriodRequest = ActivityDateRange & { refusal?: string; attempt?: number; waiting?: boolean };
export type ActivityPeriods = { workflows: PeriodRequest; assistant: PeriodRequest };
const keyOf = (range: ActivityDateRange) => `${range.from}:${range.to}`;

function duringStartup(range: PeriodRequest, day?: string) {
  return { ...range, waiting: day !== undefined && range.from <= day && day <= range.to };
}

export function usePeriodSlots(primary: PeriodRequest, periods?: ActivityPeriods, pendingDay?: string) {
  const [previous, setPrevious] = useState(["", "", ""]);
  const workflows = periods?.workflows ?? primary;
  const assistant = periods?.assistant ?? primary;
  const needed = new Map([[keyOf(primary), primary], [keyOf(workflows), workflows]]);
  if (previous.includes(keyOf(assistant))) needed.set(keyOf(assistant), assistant);
  const keys = previous.map(key => needed.has(key) ? key : "");
  for (const key of needed.keys()) {
    if (!keys.includes(key)) keys[keys.indexOf("")] = key;
  }
  if (keys.some((key, index) => key !== previous[index])) setPrevious(keys);
  const readers = Object.entries({ runs: primary, workflows, assistant });
  const slots = keys.map((key, index) => ({
    ...duringStartup(needed.get(key) ?? { from: "", to: String(index), refusal: "unused" }, pendingDay),
    readers: readers.flatMap(([name, range]) => keyOf(range) === key ? [name] : []).join(),
  }));
  return { slots, index: (range: ActivityDateRange) => keys.indexOf(keyOf(range)), workflows, assistant: duringStartup(assistant, pendingDay) };
}

type KeptPopulation = NonNullable<ReturnType<typeof keptActivityRanges.get>>["value"];
function useCurrentPopulation() {
  const clock = useContext(ServedClockContext);
  return useCallback((kept: KeptPopulation, version: number) =>
    kept.readVersion === version && systemClock.monotonicMs() - kept.readAt < kept.lifetimeMs
    && (!clock || Date.parse(clock.now()) < Date.parse(kept.selection.snapshot.expiresAt)), [clock]);
}

type PopulationSource = {
  resource: SettingsRead<ActivityPopulationSelection>;
  snapshot: RetainedRead<ActivityPopulationSelection>;
  reset: number;
  attempt: number;
};

export function usePopulationSource(client: ActivityClient | undefined, owner: readonly unknown[], range: PeriodRequest & { readers: string },
  { resource, snapshot, reset, attempt }: PopulationSource) {
  const { from, to, readers, waiting } = range;
  const rangeKey = keyOf(range);
  const revision = useMemo(() => (client && keptActivityRanges.get(client, owner, rangeKey)?.value.revision)
    ?? { from, to, version: 0 }, [client, owner, rangeKey, from, to]);
  const currentPopulation = useCurrentPopulation();
  const obsolete = useMemo(() => {
    if (!client || !readers || waiting) return undefined;
    const kept = keptActivityRanges.get(client, owner, rangeKey)?.value;
    const loaded = resource.snapshot();
    return kept && kept.selection === loaded.value && currentPopulation(kept, revision.version) ? undefined : loaded;
  }, [client, owner, rangeKey, revision, resource, readers, currentPopulation, waiting]);
  const base: RetainedRead<ActivityPopulationSelection> = waiting || (snapshot === obsolete && snapshot.state === "loaded")
    ? { state: "loading", value: snapshot.value } : snapshot;
  const request = useMemo(() => ({ resource, reset, attempt }), [resource, reset, attempt]);
  const [lastStarted, setLastStarted] = useState<typeof request>();
  const started = useCallback(() => setLastStarted(request), [request]);
  const reusable = snapshot.state === "loaded" ? snapshot !== obsolete : snapshot.state !== "idle" && lastStarted === request;
  const activeClient = readers === "assistant" && !reusable ? undefined : client;
  return { activeClient, revision, currentPopulation, obsolete, base, started };
}

const projections = new WeakMap<ActivityPopulationSelection, ReturnType<typeof projectActivityPopulation>>();
function activityProjection(selection: ActivityPopulationSelection) {
  const held = projections.get(selection);
  if (held) return held;
  const projected = projectActivityPopulation(selection);
  projections.set(selection, projected);
  return projected;
}

type Usage = { range: ActivityDateRange; assistant: AnalyticsData["assistant"] };
const unavailable = {};
function useUsageRead(client: ActivityClient | undefined, range: PeriodRequest, separate: boolean) {
  const { from, to, attempt, waiting } = range;
  const active = separate && !range.refusal ? client : undefined;
  const resource = useSettingsRead<Usage>(client ?? unavailable, active ? `activity-usage:${from}:${to}` : "activity-usage:inactive", { invalidation: "retain-deferred" });
  const reset = resource.stale();
  const revision = useMemo(() => ({ from, to, version: 0, resource }), [from, to, resource]);
  const request = useMemo(() => ({ revision, attempt, reset }), [revision, attempt, reset]);
  const subscribe = useCallback((notify: () => void) => {
    const { revision, reset } = request;
    const { from, to, resource } = revision;
    const unsubscribe = resource.subscribe(notify);
    if (!active || waiting) return unsubscribe;
    const controller = new AbortController();
    const stop = subscribeRunData(active, revision, () => resource.invalidate());
    const refresh = () => {
      if (controller.signal.aborted || resource.stale() !== reset) return;
      if (document.visibilityState === "hidden") {
        document.addEventListener("visibilitychange", refresh, { once: true, signal: controller.signal });
        return;
      }
      void resource.read(async signal => {
        const report = await active.activityReport(from, to, signal);
        return { range: { from, to }, assistant: projectAssistantUsage(report) };
      }, "DASHBOARD_READ_FAILED", undefined, controller.signal).catch((error: unknown) => rememberOpeningExpiry(revision, error));
    };
    queueMicrotask(refresh);
    return () => {
      stop();
      unsubscribe();
      controller.abort();
    };
  }, [active, request, waiting]);
  const read = useSyncExternalStore(subscribe, resource.snapshot, resource.snapshot);
  if (waiting && active) return { reading: true, usage: read.value, failed: false };
  return { reading: !!active && (read.state === "loading" || read.state === "idle"), usage: read.value,
    failed: !active || read.state === "failed" || read.state === "loading" && !!read.refusal };
}

export function useAssistantUsage(client: ActivityClient | undefined, range: PeriodRequest, population: PopulationRead | undefined, owner: readonly unknown[]) {
  const read = useUsageRead(client, range, !population);
  const [last, setLast] = useState<{ owner: readonly unknown[]; usage: Usage }>();
  const result = population ? populationUsage(population) : read;
  const held = last?.owner.every((part, index) => part === owner[index]) ? last : undefined;
  const { usage, failed, reading } = result;
  const next = failed || range.refusal ? undefined : usage && !reading && usage.assistant !== held?.usage.assistant ? { owner, usage } : held;
  if (next !== last) setLast(next);
  return { ...result, owner, usage: next?.usage };
}

function populationUsage(population: PopulationRead) {
  const current = population.selection && activityProjection(population.selection);
  return { failed: !!population.refusal || !population.request.client, reading: population.base.state === "loading",
    usage: current && { range: current.range, assistant: current.analytics.assistant } };
}

type PopulationRead = {
  request: { enabled: boolean; client?: ActivityClient };
  resource: object;
  owner: readonly unknown[];
  selection?: ActivityPopulationSelection;
  refusal?: { error: unknown };
  base: { state: string };
};

function useRefusedRefresh(range: PopulationRead) {
  const [refused, setRefused] = useState<object>();
  const retained = refused === range.resource && range.base.state === "loading";
  const next = range.refusal || retained ? range.resource : undefined;
  if (next !== refused) setRefused(next);
  return retained && !range.refusal;
}

function useDisplayedSelection(range: PopulationRead, history: ActivityPopulationSelection | undefined, summary: boolean) {
  const [last, setLast] = useState<{ owner: readonly unknown[]; selection: ActivityPopulationSelection }>();
  const current = history ?? range.selection;
  const same = range.request.enabled && last?.owner.every((item, index) => item === range.owner[index]);
  const held = same && !range.refusal && summary ? last : undefined;
  const next = summary && current && current !== held?.selection && range.base.state === "loaded" ? { owner: range.owner, selection: current } : held;
  if (next !== last) setLast(next);
  return current ?? held?.selection;
}

export function usePeriodData(range: PopulationRead, history?: ActivityPopulationSelection, summary = true) {
  const retrying = useRefusedRefresh(range);
  const displayed = useDisplayedSelection(range, history, summary);
  const projected = displayed && activityProjection(displayed);
  const data = summary && retrying ? { state: "loading" as const } : activityData(range, projected, summary);
  return { data, owner: range.resource, reading: range.base.state === "loading", blocked: range.base.state !== "loaded" };
}
function activityData(range: PopulationRead, projected: ReturnType<typeof activityProjection> | undefined, summary: boolean): ActivityViewState {
  const { refusal, request: { client, enabled } } = range;
  if (!enabled || client === undefined) return { state: "unavailable", reason: ERROR_CATALOG.DASHBOARD_READ_FAILED.text };
  if (projected === undefined && refusal !== undefined) return { state: "unavailable", reason: activityFailureText(refusal.error) };
  return projected === undefined ? { state: "loading" } : {
    state: "loaded", report: projected, ...(summary && refusal !== undefined ? { populationRefusal: activityFailureText(refusal.error) } : {}) };
}
