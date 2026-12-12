import { useDashboardCommandBinding } from "./client-context-model.js";
import { useSettingsRead, type SettingsRead } from "./settings-read-model.js";
import { systemClock } from "../../rules/time/clock.js";
import { keptActivityRanges, subscribeRunData } from "./run-data-changes.js";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityPopulationBrowseSchema, type ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import { ERROR_CATALOG, ErrorCatalogCodeSchema } from "../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { DashboardClientError } from "../client/errors.js";
import type { DashboardClient } from "../client/index.js";
import type { ActivityBrowse, ActivityDrilldownData } from "../surfaces/activity/activity-drilldown-model.js";
import type { ActivityViewState } from "../surfaces/activity/activity-view-model.js";
import type { ActivityDateRange } from "../surfaces/activity/activity-model.js";
import type { WorkflowSourcePolicy } from "../app/workflow-sources.js";
import { projectActivityPopulation } from "./activity-population.js";
import { projectActivityBrowse, refused } from "./activity-browse.js";

export type ActivityClient = Pick<DashboardClient, "activityPopulation" | "readActivityPopulation" | "exportActivityPopulationCsv" | "dashboardDay" | "runDetail" | "runSection" | "artifactUrl">;
export function activityFailureText(error: unknown): string {
  const code = ErrorCatalogCodeSchema.safeParse(error instanceof DashboardClientError ? error.code : undefined);
  return ERROR_CATALOG[code.success ? code.data : "DASHBOARD_READ_FAILED"].text;
}
const unavailableActivityClient = {};

type ActivityRequest = { client: ActivityClient | undefined; from: string; to: string; enabled: boolean };
type BrowseRequest = { request: ActivityRequest; selection: ActivityPopulationSelection | undefined; browse: string; sources: WorkflowSourcePolicy };
type SettledBrowse = { request: BrowseRequest; result?: ActivityDrilldownData; error?: unknown };
type LoadedBrowse = Extract<ActivityDrilldownData, { state: "loaded" }>;
type Completed = { resource: SettingsRead<ActivityPopulationSelection>; selection: ActivityPopulationSelection; browse: LoadedBrowse };

function useActivityRange(client: ActivityClient | undefined, range: ActivityDateRange, enabled: boolean) {
  const request = useMemo<ActivityRequest>(() => ({ client, from: range.from, to: range.to, enabled }), [client, range.from, range.to, enabled]);
  const resource = useSettingsRead<ActivityPopulationSelection>(client ?? unavailableActivityClient, `activity:${range.from}:${range.to}`);
  const base = useSyncExternalStore(resource.subscribe, resource.snapshot, resource.snapshot);
  const selection = enabled ? base.value : undefined;
  const authority = useDashboardCommandBinding()?.authority.epoch ?? client;
  const rangeKey = `${range.from}:${range.to}`;
  const revision = useMemo(() => {
    const kept = enabled && client !== undefined ? keptActivityRanges.get(client, [authority], rangeKey) : undefined;
    return kept?.value.revision ?? { from: request.from, to: request.to, version: 0 };
  }, [client, enabled, authority, rangeKey, request]);
  const subscribe = useCallback((listener: () => void) => enabled && client !== undefined
    ? subscribeRunData(client, revision, listener) : () => undefined, [client, enabled, revision]);
  const snapshot = useCallback(() => revision.version, [revision]);
  const version = useSyncExternalStore(subscribe, snapshot, snapshot);
  const settledReport = useRef<{ authority: object | undefined; selection: ActivityPopulationSelection } | undefined>(undefined);
  if (selection !== undefined) settledReport.current = { authority, selection };
  const held = enabled && client !== undefined && selection === undefined && base.state !== "failed" && settledReport.current !== undefined && settledReport.current.authority === authority ? settledReport.current.selection : undefined;
  return { request, resource, base, selection, authority, rangeKey, revision, version, held };
}

type ActivityRange = ReturnType<typeof useActivityRange>;

function useActivityRangeRead({ request, resource, revision, version, authority, rangeKey }: ActivityRange) {
  const { client, enabled } = request;
  useEffect(() => {
    if (!enabled || client === undefined) return;
    const owner = [authority];
    const kept = keptActivityRanges.get(client, owner, rangeKey)?.value;
    if (kept !== undefined && resource.snapshot().value !== kept.selection) resource.accept(kept.selection);
    if (kept !== undefined && kept.readVersion === version && systemClock.monotonicMs() - kept.readAt < kept.lifetimeMs) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      const readAt = systemClock.monotonicMs();
      void resource.read(signal => client.activityPopulation(request.from, request.to, signal), "DASHBOARD_READ_FAILED", undefined, controller.signal).then(next => {
        keptActivityRanges.keep(client, owner, rangeKey, { value: { selection: next, revision, readVersion: version, readAt,
          lifetimeMs: Date.parse(next.snapshot.expiresAt) - Date.parse(next.snapshot.generatedAt) }, at: version });
      }, () => resource.snapshot());
    });
    return () => controller.abort();
  }, [client, enabled, request, resource, revision, version, authority, rangeKey]);
}

function useActivityBrowse(range: ActivityRange, browse: ActivityBrowse | null, sources: WorkflowSourcePolicy) {
  const { request, selection, authority, rangeKey } = range;
  const { client, enabled } = request;
  const browseKey = canonicalJsonStringify(browse === null ? null : JSON.parse(JSON.stringify(browse)));
  const browseInput = useMemo(() => enabled && browseKey !== "null" ? ActivityPopulationBrowseSchema.safeParse(JSON.parse(browseKey)) : undefined, [enabled, browseKey]);
  const browseRequest = useMemo<BrowseRequest>(() => ({ request, selection, browse: browseKey, sources }), [request, selection, browseKey, sources]);
  const browseResource = useSettingsRead<ActivityDrilldownData>(client ?? unavailableActivityClient, `activity-browse:${selection?.snapshot.token ?? "none"}:${browseKey}:${canonicalJsonStringify(sources)}`);
  const cachedBrowse = useSyncExternalStore(browseResource.subscribe, browseResource.snapshot, browseResource.snapshot);
  const [observedBrowse, setSettled] = useState<SettledBrowse>();
  const settled = observedBrowse?.request === browseRequest ? observedBrowse : cachedBrowse.value === undefined ? observedBrowse : { request: browseRequest, result: cachedBrowse.value };
  useEffect(() => {
    if (!enabled || client === undefined || selection === undefined || browseInput?.success !== true) return;
    let active = true;
    void browseResource.read(async () => {
      const controller = new AbortController();
      const read = await client.readActivityPopulation(selection, browseInput.data, controller.signal);
      if (read.browse === null) throw refused();
      return projectActivityBrowse(client, { selection, result: read.browse, sources }, controller.signal);
    }, "DASHBOARD_READ_FAILED").then(result => { if (active) setSettled({ request: browseRequest, result }); }, error => {
      const entry = keptActivityRanges.get(client, [authority], rangeKey);
      if (entry !== undefined && entry.value.selection === selection) keptActivityRanges.keep(client, [authority], rangeKey, { ...entry, value: { ...entry.value, readAt: -Infinity } });
      if (active) setSettled({ request: browseRequest, error });
    });
    return () => { active = false; };
  }, [client, enabled, selection, browseInput, browseRequest, sources, browseResource, authority, rangeKey]);
  return { browseInput, browseRequest, cachedBrowse, settled };
}

type ActivityBrowseState = ReturnType<typeof useActivityBrowse>;

function retainedBrowse(settled: SettledBrowse | undefined, selection: ActivityPopulationSelection | undefined, browse: ActivityBrowse | null): boolean {
  if (settled?.result === undefined || selection === undefined || settled.request.selection !== selection || browse === null) return false;
  const previous = JSON.parse(settled.request.browse) as ActivityBrowse | null;
  return previous !== null && browse.run === undefined && previous.run === undefined && browse.metric === previous.metric && browse.workflow === previous.workflow;
}

function browseBlocked(range: ActivityRange, view: ActivityBrowseState, flags: { pending: boolean; invalidBrowse: boolean; failed: boolean }): boolean {
  return range.base.state !== "loaded" || flags.pending || flags.invalidBrowse || view.cachedBrowse.state === "failed" || flags.failed;
}

function browsePending(range: ActivityRange, view: ActivityBrowseState, current: boolean, browse: ActivityBrowse | null): boolean {
  if (browse === null || view.browseInput?.success === false) return false;
  return range.base.state === "loading" || view.cachedBrowse.state === "loading" || !current && view.cachedBrowse.state !== "failed";
}

function useBrowseView(range: ActivityRange, view: ActivityBrowseState, browse: ActivityBrowse | null) {
  const { base, selection, resource } = range;
  const { browseInput, browseRequest, cachedBrowse, settled } = view;
  const current = settled?.request === browseRequest;
  const retain = !current && retainedBrowse(settled, selection, browse);
  const invalidBrowse = browseInput?.success === false;
  const pending = browsePending(range, view, current, browse);
  const completed = useMemo<Completed | undefined>(() => current && cachedBrowse.state === "loaded" && base.state === "loaded" && settled?.result?.state === "loaded" && selection !== undefined
    ? { resource, selection, browse: settled.result } : undefined, [current, cachedBrowse.state, base.state, settled?.result, selection, resource]);
  const failed = current && settled !== undefined && "error" in settled;
  return { current, retain, invalidBrowse, pending, completed, failed, blocked: browseBlocked(range, view, { pending, invalidBrowse, failed }) };
}

function usePairHistory(range: ActivityRange, completed: Completed | undefined, browse: ActivityBrowse | null, sources: WorkflowSourcePolicy) {
  const { request: { client }, resource } = range;
  const pairScope = canonicalJsonStringify([browse?.metric ?? null, browse?.workflow ?? null, browse?.run ?? null, sources]);
  const pairResource = useSettingsRead<Completed>(client ?? unavailableActivityClient, `activity-pair:${range.request.from}:${range.request.to}:${pairScope}`);
  const pair = useSyncExternalStore(pairResource.subscribe, pairResource.snapshot, pairResource.snapshot);
  useEffect(() => {
    const held = pairResource.snapshot().value;
    if (completed !== undefined && (held?.selection !== completed.selection || held.browse !== completed.browse)) pairResource.accept(completed);
  }, [completed, pairResource]);
  return pair.value?.resource === resource ? pair.value : undefined;
}

type ExportScope = { request: ActivityRequest; resource: SettingsRead<ActivityPopulationSelection>; selection: ActivityPopulationSelection | undefined; blocked: boolean };

function exportStale(latest: ExportScope, mounted: boolean, scope: Omit<ExportScope, "blocked">): boolean {
  return !mounted || latest.request !== scope.request || latest.resource !== scope.resource || latest.selection !== scope.selection || latest.blocked;
}

function useActivityExport(range: ActivityRange, blocked: boolean) {
  const { request, resource, selection } = range;
  const { client } = request;
  const latest = useRef<ExportScope>({ request, resource, selection, blocked }); latest.current = { request, resource, selection, blocked };
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  return useCallback(async (signal?: AbortSignal) => {
    if (selection === undefined || client === undefined || exportStale(latest.current, mounted.current, { request, resource, selection })) throw refused();
    const download = await client.exportActivityPopulationCsv(selection, signal);
    if (exportStale(latest.current, mounted.current, { request, resource, selection }) || signal?.aborted) throw refused();
    return download;
  }, [client, request, resource, selection]);
}

function activityData(range: ActivityRange, projected: ReturnType<typeof projectActivityPopulation> | undefined, displayed: ActivityPopulationSelection | undefined): ActivityViewState {
  const { base, request: { client, enabled } } = range;
  if (displayed === undefined && base.state === "failed") return { state: "unavailable", reason: activityFailureText(base.error) };
  if (!enabled || client === undefined) return { state: "unavailable", reason: ERROR_CATALOG.DASHBOARD_READ_FAILED.text };
  return projected === undefined ? { state: "loading" } : { state: "loaded", report: projected };
}

function browseData(view: ActivityBrowseState, state: ReturnType<typeof useBrowseView>, history: Completed | undefined): ActivityDrilldownData | undefined {
  if (history !== undefined) return history.browse;
  if (state.invalidBrowse) return { state: "unavailable", reason: ERROR_CATALOG.ACTIVITY_POPULATION_BROWSE_INVALID.text };
  if (state.failed) return view.cachedBrowse.value ?? { state: "unavailable", reason: activityFailureText(view.settled?.error) };
  return state.current || state.retain ? view.settled?.result : undefined;
}

function activityNotice(range: ActivityRange, view: ActivityBrowseState, state: ReturnType<typeof useBrowseView>, history: Completed | undefined): string {
  if (range.base.state === "failed") return activityFailureText(range.base.error);
  if (view.cachedBrowse.state === "failed") return activityFailureText(view.cachedBrowse.error);
  return state.pending && (state.retain || history !== undefined) ? "Refreshing Analytics selection…" : "";
}

export function useActivityWiring(client: ActivityClient | undefined, range: ActivityDateRange, browse: ActivityBrowse | null, sources: WorkflowSourcePolicy, enabled: boolean) {
  const activityRange = useActivityRange(client, range, enabled);
  useActivityRangeRead(activityRange);
  const view = useActivityBrowse(activityRange, browse, sources);
  const state = useBrowseView(activityRange, view, browse);
  const pairHistory = usePairHistory(activityRange, state.completed, browse, sources);
  const history = !state.invalidBrowse && state.completed === undefined ? pairHistory : undefined;
  const exportCsv = useActivityExport(activityRange, state.blocked);
  const displayed = history?.selection ?? activityRange.selection ?? activityRange.held;
  const projected = useMemo(() => displayed === undefined ? undefined : projectActivityPopulation(displayed), [displayed]);
  return { data: activityData(activityRange, projected, displayed), browse: browseData(view, state, history), pending: state.pending,
    reading: enabled && client !== undefined && activityRange.base.state === "loading", exportReady: !state.blocked,
    notice: activityNotice(activityRange, view, state, history), exportCsv };
}
