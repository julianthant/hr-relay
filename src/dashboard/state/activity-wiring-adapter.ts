import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityPopulationBrowseSchema, type ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { systemClock } from "../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { WorkflowSourcePolicy } from "../app/workflow-sources.js";
import type { DashboardClient } from "../client/index.js";
import type { ActivityBrowse, ActivityDrilldownData } from "../surfaces/activity/activity-drilldown-model.js";
import type { ActivityViewState } from "../surfaces/activity/activity-view-model.js";
import type { ActivityDateRange } from "../surfaces/activity/activity-model.js";
import { projectActivityPopulation } from "./activity-population.js";
import { activityFailureText, browseFailure, refused, watchActivityBrowse, type BrowseResult } from "./activity-browse.js";
import { rememberRefusal, retainedBrowse, sameBrowseSelection, type BrowseRequest, type SettledBrowse } from "./activity-browse-view-model.js";
import { useDashboardCommandBinding } from "./client-context-model.js";
import { keptActivityRanges, subscribeRunData } from "./run-data-changes.js";
import { useSettingsRead, type RetainedRead, type SettingsRead, type SettingsReadInvalidation } from "./settings-read-model.js";
export type ActivityClient = Pick<DashboardClient, "activityPopulation" | "readActivityPopulation" | "exportActivityPopulationCsv" | "dashboardDay" | "runDetail" | "runSection" | "artifactUrl">;
const unavailableActivityClient = {};
type ActivityRequest = { client: ActivityClient | undefined; from: string; to: string; enabled: boolean };
function useActivityRead<Value>(client: ActivityClient | undefined, name: string, invalidation: SettingsReadInvalidation) {
  const resource = useSettingsRead<Value>(client ?? unavailableActivityClient, name, { invalidation });
  return { resource, read: useSyncExternalStore(resource.subscribe, resource.snapshot, resource.snapshot), reset: resource.stale() };
}
function useActivityOwner(client: ActivityClient | undefined) {
  const binding = useDashboardCommandBinding();
  const authority = binding?.authority.epoch ?? client;
  const actor = binding?.scope.actorId;
  return useMemo(() => [authority, actor, client], [authority, actor, client]);
}
type KeptPopulation = NonNullable<ReturnType<typeof keptActivityRanges.get>>["value"];
function currentPopulation(kept: KeptPopulation, version: number): boolean {
  return kept.readVersion === version && systemClock.monotonicMs() - kept.readAt < kept.lifetimeMs;
}
function admittedPopulation(snapshot: RetainedRead<ActivityPopulationSelection>, obsolete: RetainedRead<ActivityPopulationSelection> | undefined): RetainedRead<ActivityPopulationSelection> {
  return snapshot === obsolete && snapshot.state === "loaded" ? { state: "loading", value: snapshot.value } : snapshot;
}
function useActivityRange(client: ActivityClient | undefined, range: ActivityDateRange, enabled: boolean, attempt: number) {
  const request = useMemo<ActivityRequest>(() => ({ client, from: range.from, to: range.to, enabled }), [client, range.from, range.to, enabled]);
  const { resource, read: snapshot, reset } = useActivityRead<ActivityPopulationSelection>(client, `activity:${range.from}:${range.to}`, "retain-deferred");
  const activeClient = enabled ? client : undefined;
  const owner = useActivityOwner(client);
  const rangeKey = `${range.from}:${range.to}`;
  const { revision, obsolete } = useMemo(() => {
    const kept = activeClient === undefined ? undefined : keptActivityRanges.get(activeClient, owner, rangeKey)?.value;
    const revision = kept?.revision ?? { from: request.from, to: request.to, version: 0 };
    const obsolete = kept !== undefined && !currentPopulation(kept, revision.version) ? resource.snapshot() : undefined;
    return { revision, obsolete };
  }, [activeClient, owner, rangeKey, request, resource]);
  const base = admittedPopulation(snapshot, obsolete);
  const selection = enabled ? base.value : undefined;
  const subscribe = useCallback((listener: () => void) => activeClient === undefined ? () => undefined : subscribeRunData(activeClient, revision, () => {
    resource.invalidate();
    listener();
  }), [activeClient, resource, revision]);
  const version = useSyncExternalStore(subscribe, () => revision.version, () => revision.version);
  const [settledReport, setSettledReport] = useState<{ owner: typeof owner; selection: ActivityPopulationSelection }>();
  const settled = enabled && settledReport?.owner === owner ? settledReport : undefined;
  const nextSettled = enabled && base.state === "loaded" && settled?.selection !== base.value ? { owner, selection: base.value } : settled;
  if (nextSettled !== settledReport) setSettledReport(nextSettled);
  const refusal = base.state === "failed" ? base : base.state === "loading" ? base.refusal : undefined;
  useEffect(() => {
    if (activeClient === undefined) return;
    const kept = keptActivityRanges.get(activeClient, owner, rangeKey)?.value;
    if (kept !== undefined && resource.snapshot().value !== kept.selection) resource.accept(kept.selection);
    if (kept !== undefined && currentPopulation(kept, version)) return;
    if (resource.snapshot().state === "loaded") return resource.invalidate();
    const controller = new AbortController();
    queueMicrotask(function refresh() {
      if (controller.signal.aborted || revision.version !== version || resource.stale() !== reset) return;
      if (document.visibilityState === "hidden") {
        return document.addEventListener("visibilitychange", refresh, { once: true, signal: controller.signal });
      }
      const readAt = systemClock.monotonicMs();
      void resource.read(signal => activeClient.activityPopulation(request.from, request.to, signal), "DASHBOARD_READ_FAILED", undefined, controller.signal).then(next => {
        keptActivityRanges.keep(activeClient, owner, rangeKey, { value: { selection: next, revision, readVersion: version, readAt,
          lifetimeMs: Date.parse(next.snapshot.expiresAt) - Date.parse(next.snapshot.generatedAt) }, at: version });
      }, () => resource.snapshot());
    });
    return () => controller.abort();
  }, [activeClient, request, resource, revision, version, owner, rangeKey, attempt, reset]);
  return { request, resource, base, selection, owner, rangeKey, reset, refusal, held: refusal === undefined ? settled?.selection : undefined };
}
type ActivityRange = ReturnType<typeof useActivityRange>;
type Completed = { resource: SettingsRead<ActivityPopulationSelection>; selection: ActivityPopulationSelection; browse: Extract<ActivityDrilldownData, { state: "loaded" }> };
function expirePopulation(client: ActivityClient, owner: ActivityRange["owner"], rangeKey: string, selection: ActivityPopulationSelection): void {
  const entry = keptActivityRanges.get(client, owner, rangeKey);
  if (entry !== undefined && entry.value.selection === selection) {
    keptActivityRanges.keep(client, owner, rangeKey, { ...entry, value: { ...entry.value, readAt: -Infinity } });
  }
}
function activityPairScope(browse: ActivityBrowse | null, sources: WorkflowSourcePolicy) {
  return canonicalJsonStringify([browse?.metric ?? null, browse?.workflow ?? null, browse?.run ?? null, sources]);
}
function useActivityBrowse(range: ActivityRange, browse: ActivityBrowse | null, sources: WorkflowSourcePolicy, attempt: number) {
  const { request, resource, base, selection, owner, rangeKey, reset } = range;
  const { client, enabled } = request;
  const pairScope = activityPairScope(browse, sources);
  const { resource: pairResource, read: pair } = useActivityRead<Completed>(client, `activity-pair:${request.from}:${request.to}:${pairScope}`, "retain");
  const history = enabled && pair.value?.resource === resource ? pair.value : undefined;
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
    if (client === undefined) return;
    if (base.state !== "loaded" || selection === undefined || browseInput?.success !== true) return watchActivityBrowse(client, browseResource, base);
    const run = browseInput.data.run !== undefined;
    const held = pairResource.snapshot().value;
    const refresh = !run && held?.resource === resource && held.selection !== selection;
    const current = () => resource.stale() === reset && resource.snapshot() === base;
    const settle = (result: ActivityDrilldownData) => {
      const next = { request: browseRequest, result };
      setObserved(next);
      setRefusal(previous => rememberRefusal(previous, next));
    };
    const expire = () => expirePopulation(client, owner, rangeKey, selection);
    return watchActivityBrowse(client, browseResource, base, { selection, browse: browseInput.data, sources, refresh, current, settle, expire });
  }, [base, client, selection, browseInput, browseRequest, sources, browseResource, owner, rangeKey, resource, reset, pairResource]);
  const retainedRefusal = refusal !== undefined && sameBrowseSelection(refusal.request, browseRequest) ? refusal.result : undefined;
  const currentFailure = useMemo(() => base.state === "loaded" && cachedBrowse.state === "failed"
    ? browseFailure(cachedBrowse.error) : undefined, [base.state, cachedBrowse]);
  return { browseInput, browseRequest, cachedBrowse, settled, loaded, retainedRefusal, currentFailure, pairResource, history };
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
function usePairHistory(pairResource: SettingsRead<Completed>, completed: Completed | undefined) {
  useEffect(() => {
    const held = pairResource.snapshot().value;
    if (completed !== undefined && (held?.selection !== completed.selection || held.browse !== completed.browse)) pairResource.accept(completed);
  }, [completed, pairResource]);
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
function activityData(range: ActivityRange, projected: ReturnType<typeof projectActivityPopulation> | undefined, summary: boolean): ActivityViewState {
  const { refusal, request: { client, enabled } } = range;
  if (!enabled || client === undefined) return { state: "unavailable", reason: ERROR_CATALOG.DASHBOARD_READ_FAILED.text };
  if (projected === undefined && refusal !== undefined) return { state: "unavailable", reason: activityFailureText(refusal.error) };
  return projected === undefined ? { state: "loading" } : {
    state: "loaded", report: projected, ...(summary && refusal !== undefined ? { populationRefusal: activityFailureText(refusal.error) } : {}) };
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
  { sources, enabled, attempt = 0 }: { sources: WorkflowSourcePolicy; enabled: boolean; attempt?: number }) {
  const activityRange = useActivityRange(client, range, enabled, attempt);
  const view = useActivityBrowse(activityRange, browse, sources, attempt);
  const state = useBrowseView(activityRange, view, browse);
  usePairHistory(view.pairResource, state.completed);
  const history = !state.invalidBrowse && !view.loaded ? view.history : undefined;
  const exportCsv = useActivityExport(activityRange, state.blocked);
  const displayed = history?.selection ?? activityRange.selection ?? activityRange.held;
  const projected = useMemo(() => displayed === undefined ? undefined : projectActivityPopulation(displayed), [displayed]);
  return { data: activityData(activityRange, projected, browse === null), browse: browseData(view, state, history), authoritativeBrowse: true, pending: state.pending, exportReady: !state.blocked,
    reading: enabled && client !== undefined && activityRange.base.state === "loading", notice: activityNotice(activityRange, view, state, history), exportCsv, owner: activityRange.resource };
}
