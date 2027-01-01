import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { DashboardClient } from "../client/index.js";
import type { ActivityDateRange } from "../surfaces/activity/activity-model.js";
import { dashboardVisible, subscribeDashboardVisibility } from "./served-clock.js";
import { subscribeRunData } from "./run-data-changes.js";
import { useSettingsRead, type SettingsReadInvalidation } from "./settings-read-model.js";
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

export function useSlots(primary: Slot, periods?: { workflows: PeriodRequest; assistant: PeriodRequest }) {
  const [previous, setPrevious] = useState(["", "", ""]);
  const workflows = periods ? { ...periods.workflows, enabled: !periods.workflows.waiting && !periods.workflows.refusal } : primary;
  const needed = new Map<string, Slot>();
  for (const range of [primary, workflows]) {
    if (range.enabled) needed.set(key(range), range);
  }
  const usage = periods?.assistant;
  const assistant = usage && !usage.waiting && !usage.refusal ? key(usage) : "";
  if (usage && assistant && previous.includes(assistant) && !needed.has(assistant)) {
    needed.set(assistant, { ...usage, enabled: true });
  }
  const keys = previous.map(value => needed.has(value) ? value : "");
  for (const value of needed.keys()) {
    if (!keys.includes(value)) keys[keys.indexOf("")] = value;
  }
  if (keys.some((value, index) => value !== previous[index])) setPrevious(keys);
  const slot = (index: number) => needed.get(keys[index]) ?? inactive;
  const index = (range: Slot) => range.enabled ? keys.indexOf(key(range)) : keys.indexOf("");
  return { first: slot(0), second: slot(1), third: slot(2), primary: index(primary), workflows: index(workflows), assistant: keys.indexOf(assistant) };
}

export type ActivityClient = Partial<Pick<DashboardClient, "activityReport">> & Pick<DashboardClient, "activityPopulation" | "readActivityPopulation" | "exportActivityPopulationCsv" | "dashboardDay" | "runDetail" | "runSection" | "artifactUrl">;
const unavailableActivityClient = {};
export function useActivityRead<Value>(client: ActivityClient | undefined, name: string, invalidation: SettingsReadInvalidation) {
  const resource = useSettingsRead<Value>(client ?? unavailableActivityClient, name, { invalidation });
  return { resource, read: useSyncExternalStore(resource.subscribe, resource.snapshot, resource.snapshot), reset: resource.stale() };
}
function useSummary(client: ActivityClient | undefined, range: PeriodRequest) {
  const { from, to, attempt } = range;
  const resource = useSettingsRead<ReturnType<typeof projectAssistantUsage>>(client ?? unavailableActivityClient, "activity-usage:" + key(range), { invalidation: "retain-deferred" });
  const reset = resource.stale();
  const shown = useSyncExternalStore(subscribeDashboardVisibility, dashboardVisible, dashboardVisible);
  const revision = useMemo(() => ({ from, to, version: 0 }), [from, to, resource]);
  const listen = useCallback((notify: () => void) => {
    const unsubscribe = resource.subscribe(notify);
    if (!client?.activityReport) return unsubscribe;
    const stop = subscribeRunData(client, revision, () => resource.invalidate());
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && dashboardVisible() && resource.stale() === reset;
    if (shown && resource.snapshot().state !== "loaded") queueMicrotask(() => {
      if (!current() || !client.activityReport) return;
      const report = client.activityReport;
      void resource.read(async signal => projectAssistantUsage(await report(from, to, signal)),
        "DASHBOARD_READ_FAILED", undefined, { signal: controller.signal, current }).then(() => undefined, () => resource.snapshot());
    });
    return () => {
      unsubscribe();
      controller.abort();
      stop();
    };
  }, [client, resource, revision, from, to, reset, attempt, shown]);
  const read = useSyncExternalStore(listen, resource.snapshot, resource.snapshot);
  const failed = !client?.activityReport || read.state === "failed" || read.state === "loading" && !!read.refusal;
  return { failed, reading: !failed && read.state !== "loaded", owner: resource, assistant: failed ? undefined : read.value };
}

export function useAssistantUsage(client: ActivityClient | undefined, range?: PeriodRequest, population?: ActivityRange) {
  const shared = population?.request.enabled ? population : undefined;
  const separate = range && !range.waiting && !range.refusal && !shared ? range : undefined;
  const summary = useSummary(separate ? client : undefined, separate ?? inactive);
  const result = shared ? {
    failed: !client || !!shared.refusal, reading: shared.base.state === "loading", owner: shared.resource,
    assistant: shared.selection && !shared.refusal ? projectAssistantUsage(shared.selection.report) : undefined,
  } : summary;
  return { ...result, usage: range && result.assistant ? { range, assistant: result.assistant } : undefined };
}

export function useReportData(range: ActivityRange, history?: ActivityPopulationSelection, summary = true) {
  const [last, setLast] = useState<{ owner: ActivityRange["owner"]; selection: ActivityPopulationSelection }>();
  const current = history ?? range.selection;
  const held = summary && range.request.enabled && !range.refusal && last?.owner.every((part, index) => part === range.owner[index]) ? last : undefined;
  const next = summary && current && range.base.state === "loaded" && current !== held?.selection ? { owner: range.owner, selection: current } : held;
  if (next !== last) setLast(next);
  const displayed = range.refusal && summary ? undefined : current ?? held?.selection;
  const projected = useMemo(() => displayed && projectActivityPopulation(displayed), [displayed]);
  return { data: activityData(range, projected, summary), owner: range.resource, reading: range.request.enabled && !!range.request.client && range.base.state === "loading", blocked: range.base.state !== "loaded" };
}
function activityData(range: ActivityRange, projected: ReturnType<typeof projectActivityPopulation> | undefined, summary: boolean): ActivityViewState {
  const { refusal, request: { client, enabled } } = range;
  if (!enabled || client === undefined) return { state: "unavailable", reason: ERROR_CATALOG.DASHBOARD_READ_FAILED.text };
  if (projected === undefined && refusal !== undefined) return { state: "unavailable", reason: activityFailureText(refusal.error) };
  return projected === undefined ? { state: "loading" } : {
    state: "loaded", report: projected, ...(summary && refusal !== undefined ? { populationRefusal: activityFailureText(refusal.error) } : {}) };
}
