import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityPopulationBrowseSchema, type ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { WorkflowSourcePolicy } from "../app/workflow-sources.js";
import type { ActivityBrowse, ActivityDrilldownData } from "../surfaces/activity/activity-drilldown-model.js";
import type { ActivityDateRange } from "../surfaces/activity/activity-model.js";
import { activityFailureText, browseFailure, projectActivityBrowse, refused } from "./activity-browse.js";
import { rememberRefusal, retainedBrowse, sameBrowseSelection, type BrowseRequest, type SettledBrowse } from "./activity-browse-view-model.js";
import { awaitsOpeningDay, freshPopulation, usePopulationRead, useActivityRead, useSlots, useAssistantUsage, useReportData,
  type Slot, type ActivityClient, type PeriodRequest } from "./activity-periods.js";
import { systemClock } from "../../rules/time/clock.js";
import { useDashboardCommandBinding } from "./client-context-model.js";
import { dashboardVisible, subscribeDashboardVisibility } from "./served-clock.js";
import { keptActivityRanges, subscribeRunData } from "./run-data-changes.js";
import { SettingsReadSuperseded, type SettingsRead } from "./settings-read-model.js";
export type { ActivityClient } from "./activity-periods.js";

function useActivityOwner(client: ActivityClient | undefined) {
  const binding = useDashboardCommandBinding();
  const authority = binding?.authority.epoch ?? client;
  const actor = binding?.scope.actorId;
  return useMemo(() => [authority, actor, client], [authority, actor, client]);
}
function useActivityRange(client: ActivityClient | undefined, range: Slot, openingDay?: string) {
  const { enabled, attempt } = range;
  const request = useMemo(() => ({ client, from: range.from, to: range.to, enabled }), [client, range.from, range.to, enabled]);
  const activeClient = enabled ? client : undefined;
  const owner = useActivityOwner(client);
  const { resource, base, reset, rangeKey, revision, selection, withheld } = usePopulationRead(request, owner);
  const subscribe = useCallback((listener: () => void) => activeClient === undefined ? () => undefined : subscribeRunData(activeClient, revision, () => {
    resource.invalidate();
    listener();
  }), [activeClient, resource, revision]);
  const version = useSyncExternalStore(subscribe, () => revision.version, () => revision.version);
  const shown = useSyncExternalStore(subscribeDashboardVisibility, dashboardVisible, dashboardVisible);
  const ready = shown && !awaitsOpeningDay(request, openingDay);
  const refusal = base.state === "failed" ? base : base.state === "loading" ? base.refusal : undefined;
  useEffect(() => {
    if (activeClient === undefined) return;
    const kept = keptActivityRanges.get(activeClient, owner, rangeKey)?.value;
    const snapshot = resource.snapshot();
    if (freshPopulation(kept, version, reset) && (snapshot.state === "idle" || snapshot.state === "loaded")) {
      if (snapshot.value !== kept.selection) resource.accept(kept.selection);
      return;
    }
    const { state } = snapshot;
    if (state === "loaded" || state === "failed") return resource.invalidate();
    if (!ready) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && dashboardVisible() && revision.version === version && resource.stale() === reset;
    queueMicrotask(() => {
      if (!current()) return;
      const readAt = systemClock.monotonicMs();
      void resource.read(signal => activeClient.activityPopulation(request.from, request.to, signal), "DASHBOARD_READ_FAILED", undefined, { signal: controller.signal, current }).then(next => {
        if (!current()) return;
        keptActivityRanges.keep(activeClient, owner, rangeKey, { value: { selection: next, revision, reset, readVersion: version, readAt,
          lifetimeMs: (Date.parse(next.snapshot.expiresAt) - Date.parse(next.snapshot.generatedAt)) / 2 }, at: version });
      }, () => resource.snapshot());
    });
    return () => controller.abort();
  }, [activeClient, request, resource, revision, version, owner, rangeKey, attempt, reset, ready]);
  return { request, resource, base, selection, withheld, owner, rangeKey, reset, refusal, shown };
}
export type ActivityRange = ReturnType<typeof useActivityRange>;
type Completed = { resource: SettingsRead<ActivityPopulationSelection>; selection: ActivityPopulationSelection; browse: Extract<ActivityDrilldownData, { state: "loaded" }> };
type BrowseResult = { selection: ActivityPopulationSelection; data: ActivityDrilldownData };
function expirePopulation(client: ActivityClient, owner: ActivityRange["owner"], rangeKey: string, selection: ActivityPopulationSelection): void {
  const entry = keptActivityRanges.get(client, owner, rangeKey);
  if (entry !== undefined && entry.value.selection === selection) {
    keptActivityRanges.keep(client, owner, rangeKey, { ...entry, value: { ...entry.value, readAt: -Infinity } });
  }
}
function useActivityBrowse(range: ActivityRange, browse: ActivityBrowse | null, sources: WorkflowSourcePolicy, attempt: number) {
  const { request, resource, base, selection, owner, rangeKey, reset, shown } = range;
  const { client, enabled } = request;
  const browseKey = canonicalJsonStringify(browse === null ? null : JSON.parse(JSON.stringify(browse)));
  const browseInput = useMemo(() => enabled && browseKey !== "null" ? ActivityPopulationBrowseSchema.safeParse(JSON.parse(browseKey)) : undefined, [enabled, browseKey]);
  const { resource: browseResource, read: cachedBrowse } = useActivityRead<BrowseResult>(client,
    `activity-browse:${reset}:${attempt}:${selection?.snapshot.token ?? "none"}:${sha256Hex(browseKey)}:${canonicalJsonStringify(sources)}`, "defer");
  const browseRequest = useMemo<BrowseRequest>(() => ({ request, resource, selection, browse: browseKey, sources }), [request, resource, selection, browseKey, sources]);
  const [observed, setObserved] = useState<SettledBrowse>();
  const [refusal, setRefusal] = useState<SettledBrowse>();
  const loaded = base.state === "loaded" && cachedBrowse.state === "loaded" && cachedBrowse.value.selection === selection;
  const settled = loaded ? { request: browseRequest, result: cachedBrowse.value.data } : observed;
  useEffect(() => {
    if (!shown || base.state !== "loaded" || client === undefined || selection === undefined || browseInput?.success !== true) return;
    if (browseResource.snapshot().value?.selection === selection || browseResource.snapshot().state === "failed") return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && dashboardVisible() && resource.stale() === reset && resource.snapshot() === base;
    const settle = (result: ActivityDrilldownData) => {
      if (!current()) return;
      const next = { request: browseRequest, result };
      setObserved(next);
      setRefusal(previous => rememberRefusal(previous, next));
    };
    const fail = (error: unknown) => {
      if (!current() || error instanceof SettingsReadSuperseded) return;
      expirePopulation(client, owner, rangeKey, selection);
      settle(browseFailure(error));
    };
    queueMicrotask(() => {
      if (!current()) return;
      void browseResource.read(async signal => {
        const read = await client.readActivityPopulation(selection, browseInput.data, signal);
        if (!current()) throw new SettingsReadSuperseded();
        if (read.browse === null) throw refused();
        const data = await projectActivityBrowse(client, { selection, result: read.browse, sources, current }, signal);
        return { selection, data };
      }, "DASHBOARD_READ_FAILED", undefined, { signal: controller.signal, current }).then(value => settle(value.data), fail);
    });
    return () => controller.abort();
  }, [base, client, selection, browseInput, browseRequest, sources, browseResource, owner, rangeKey, resource, reset, shown]);
  const retainedRefusal = refusal !== undefined && sameBrowseSelection(refusal.request, browseRequest) ? refusal.result : undefined;
  const currentFailure = useMemo(() => base.state === "loaded" && cachedBrowse.state === "failed"
    ? browseFailure(cachedBrowse.error) : undefined, [base.state, cachedBrowse]);
  return { browseInput, browseRequest, cachedBrowse, settled, loaded, retainedRefusal, currentFailure };
}
type ActivityBrowseState = ReturnType<typeof useActivityBrowse>;
function useBrowseView(range: ActivityRange, view: ActivityBrowseState, browse: ActivityBrowse | null) {
  const { base, selection, resource } = range;
  const { browseInput, browseRequest, cachedBrowse, settled, loaded } = view;
  const current = loaded || view.currentFailure !== undefined;
  const retain = !current && retainedBrowse(settled, browseRequest, browse);
  const invalidBrowse = browseInput?.success === false;
  const pending = browseInput?.success === true && (base.state === "loading" || (base.state === "loaded" && !current));
  const completed = useMemo<Completed | undefined>(() => loaded && settled?.result.state === "loaded" && selection !== undefined
    ? { resource, selection, browse: settled.result } : undefined, [loaded, settled?.result, selection, resource]);
  return { current, retain, invalidBrowse, pending, completed, blocked: base.state !== "loaded" || pending || invalidBrowse || cachedBrowse.state === "failed" };
}
function usePairHistory(range: ActivityRange, completed: Completed | undefined, browse: ActivityBrowse | null, sources: WorkflowSourcePolicy) {
  const [shown, setShown] = useState<Completed["browse"]>();
  if (completed && shown !== completed.browse) setShown(completed.browse);
  const pairScope = canonicalJsonStringify([browse?.metric ?? null, browse?.workflow ?? null, browse?.run ?? null, sources]);
  const { resource: pairResource, read: pair } = useActivityRead<Completed>(range.request.client, `activity-pair:${range.request.from}:${range.request.to}:${pairScope}`, "retain");
  useEffect(() => {
    const held = pairResource.snapshot().value;
    if (completed !== undefined && (held?.selection !== completed.selection || held.browse !== completed.browse)) pairResource.accept(completed);
  }, [completed, pairResource]);
  const pairForRange = range.request.enabled && pair.value?.resource === range.resource ? pair.value : undefined;
  return { pairForRange, shown };
}
function useActivityExport(range: ActivityRange, blocked: boolean) {
  const { request, request: { client }, resource, selection } = range;
  const admitted = { request, resource, selection, blocked };
  const latest = useRef(admitted);
  latest.current = admitted;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  return useCallback(async (signal?: AbortSignal) => {
    const reset = resource.stale();
    const stale = () => !mounted.current || latest.current.request !== request || latest.current.resource !== resource || latest.current.selection !== selection
      || latest.current.blocked || resource.snapshot().state !== "loaded" || resource.stale() !== reset;
    if (selection === undefined || client === undefined || stale()) throw refused();
    const download = await client.exportActivityPopulationCsv(selection, signal);
    if (stale() || signal?.aborted) throw refused();
    return download;
  }, [client, request, resource, selection]);
}
function browseData(view: ActivityBrowseState, state: ReturnType<typeof useBrowseView>, history: Completed | undefined): ActivityDrilldownData | undefined {
  if (history !== undefined) return history.browse;
  if (state.invalidBrowse) return { state: "unavailable", reason: ERROR_CATALOG.ACTIVITY_POPULATION_BROWSE_INVALID.text };
  if (state.completed !== undefined) return state.completed.browse;
  const refusal = view.currentFailure ?? view.retainedRefusal;
  if (refusal !== undefined) return refusal;
  if (state.current || state.retain) return view.settled?.result;
  return undefined;
}
function activityNotice(range: ActivityRange, view: ActivityBrowseState, state: ReturnType<typeof useBrowseView>, history: Completed | undefined): string {
  if (range.base.state === "failed") return activityFailureText(range.base.error);
  if (view.cachedBrowse.state === "failed") return activityFailureText(view.cachedBrowse.error);
  return state.pending && (state.retain || history !== undefined) ? "Refreshing Analytics selection…" : "";
}
export function useActivityWiring(client: ActivityClient | undefined, range: ActivityDateRange, browse: ActivityBrowse | null,
  { sources, enabled, attempt = 0, periods, openingDay }: {
    sources: WorkflowSourcePolicy; enabled: boolean; attempt?: number; openingDay?: string;
    periods?: { workflows: PeriodRequest; assistant: PeriodRequest };
  }) {
  const primary = { ...range, attempt, enabled };
  const secondary = browse || !periods ? undefined : periods;
  const slots = useSlots(primary, secondary);
  const first = useActivityRange(client, slots.first, openingDay);
  const second = useActivityRange(client, slots.second, openingDay);
  const reads = [first, second];
  const activityRange = reads[slots.primary];
  const workflows = useReportData(reads[slots.workflows], undefined, browse === null);
  const assistant = useAssistantUsage(client, secondary?.assistant, reads[slots.assistant], openingDay);
  const view = useActivityBrowse(activityRange, browse, sources, attempt);
  const state = useBrowseView(activityRange, view, browse);
  const { pairForRange, shown } = usePairHistory(activityRange, state.completed, browse, sources);
  const history = !state.invalidBrowse && !view.loaded ? pairForRange : undefined;
  const hidden = history !== undefined && history.browse !== shown;
  const exportCsv = useActivityExport(activityRange, state.blocked);
  const report = useReportData(activityRange, history?.selection, browse === null, hidden);
  const screenData = hidden && view.currentFailure?.state === "unavailable" ? view.currentFailure : report.screenData;
  return { ...report, screenData, workflows: { ...workflows, data: workflows.screenData }, assistant,
    browse: browseData(view, state, history), authoritativeBrowse: true, pending: state.pending,
    exportReady: !state.blocked && enabled, notice: activityNotice(activityRange, view, state, history), exportCsv };
}
