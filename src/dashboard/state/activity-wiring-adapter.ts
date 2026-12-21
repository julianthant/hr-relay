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
type BrowseRequest = { request: ActivityRequest; authority: object | undefined; selection: ActivityPopulationSelection | undefined; browse: string; sources: WorkflowSourcePolicy };
type SettledBrowse = { request: BrowseRequest; result?: ActivityDrilldownData; error?: unknown };
type LoadedBrowse = Extract<ActivityDrilldownData, { state: "loaded" }>;
type Completed = { resource: SettingsRead<ActivityPopulationSelection>; selection: ActivityPopulationSelection; browse: LoadedBrowse };

function useActivityRead<Value>(client: ActivityClient | undefined, name: string) {
  const resource = useSettingsRead<Value>(client ?? unavailableActivityClient, name);
  return { resource, read: useSyncExternalStore(resource.subscribe, resource.snapshot, resource.snapshot) };
}

function useActivityRange(client: ActivityClient | undefined, range: ActivityDateRange, enabled: boolean, attempt: number) {
  const request = useMemo<ActivityRequest>(() => ({ client, from: range.from, to: range.to, enabled }), [client, range.from, range.to, enabled]);
  const { resource, read: base } = useActivityRead<ActivityPopulationSelection>(client, `activity:${range.from}:${range.to}`);
  const selection = enabled ? base.value : undefined;
  const activeClient = enabled ? client : undefined;
  const authority = useDashboardCommandBinding()?.authority.epoch ?? client;
  const rangeKey = `${range.from}:${range.to}`;
  const revision = useMemo(() => {
    const kept = activeClient === undefined ? undefined : keptActivityRanges.get(activeClient, [authority], rangeKey);
    return kept?.value.revision ?? { from: request.from, to: request.to, version: 0 };
  }, [activeClient, authority, rangeKey, request]);
  const subscribe = useCallback((listener: () => void) => activeClient === undefined
    ? () => undefined : subscribeRunData(activeClient, revision, listener), [activeClient, revision]);
  const snapshot = useCallback(() => revision.version, [revision]);
  const version = useSyncExternalStore(subscribe, snapshot, snapshot);
  const settledReport = useRef<{ authority: object | undefined; selection: ActivityPopulationSelection } | undefined>(undefined);
  if (selection !== undefined) settledReport.current = { authority, selection };
  const held = activeClient !== undefined && selection === undefined && base.state !== "failed" && settledReport.current?.authority === authority ? settledReport.current?.selection : undefined;
  useEffect(() => {
    if (activeClient === undefined) return;
    const owner = [authority];
    const kept = keptActivityRanges.get(activeClient, owner, rangeKey)?.value;
    if (kept !== undefined && resource.snapshot().value !== kept.selection) resource.accept(kept.selection);
    if (kept !== undefined && kept.readVersion === version && systemClock.monotonicMs() - kept.readAt < kept.lifetimeMs) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      const readAt = systemClock.monotonicMs();
      void resource.read(signal => activeClient.activityPopulation(request.from, request.to, signal), "DASHBOARD_READ_FAILED", undefined, controller.signal).then(next => {
        keptActivityRanges.keep(activeClient, owner, rangeKey, { value: { selection: next, revision, readVersion: version, readAt,
          lifetimeMs: Date.parse(next.snapshot.expiresAt) - Date.parse(next.snapshot.generatedAt) }, at: version });
      }, () => resource.snapshot());
    });
    return () => controller.abort();
  }, [activeClient, request, resource, revision, version, authority, rangeKey, attempt]);
  return { request, resource, base, selection, authority, rangeKey, held };
}

type ActivityRange = ReturnType<typeof useActivityRange>;

function useActivityBrowse(range: ActivityRange, browse: ActivityBrowse | null, sources: WorkflowSourcePolicy, attempt: number) {
  const { request, selection, authority, rangeKey } = range;
  const { client, enabled } = request;
  const browseKey = canonicalJsonStringify(browse === null ? null : JSON.parse(JSON.stringify(browse)));
  const browseInput = useMemo(() => enabled && browseKey !== "null" ? ActivityPopulationBrowseSchema.safeParse(JSON.parse(browseKey)) : undefined, [enabled, browseKey]);
  const browseRequest = useMemo<BrowseRequest>(() => ({ request, authority, selection, browse: browseKey, sources }), [request, authority, selection, browseKey, sources]);
  const { resource: browseResource, read: cachedBrowse } = useActivityRead<ActivityDrilldownData>(client, `activity-browse:${selection?.snapshot.token ?? "none"}:${browseKey}:${canonicalJsonStringify(sources)}`);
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
      if (active) setSettled({ request: browseRequest, error, result: { state: "unavailable", reason: activityFailureText(error) } });
    });
    return () => { active = false; };
  }, [client, enabled, selection, browseInput, browseRequest, sources, browseResource, authority, rangeKey, attempt]);
  return { browseInput, browseRequest, cachedBrowse, settled };
}

type ActivityBrowseState = ReturnType<typeof useActivityBrowse>;

function retainedBrowse(settled: SettledBrowse | undefined, selection: ActivityPopulationSelection | undefined, browse: ActivityBrowse | null): boolean {
  if (settled?.result === undefined || "error" in settled || selection === undefined || settled.request.selection !== selection || browse === null) return false;
  const previous = JSON.parse(settled.request.browse) as ActivityBrowse | null;
  return previous !== null && browse.run === undefined && previous.run === undefined && browse.metric === previous.metric && browse.workflow === previous.workflow;
}

function browsePending(range: ActivityRange, view: ActivityBrowseState, current: boolean, browse: ActivityBrowse | null): boolean {
  if (browse === null || view.browseInput?.success === false) return false;
  if (range.base.state === "loading") return true;
  return range.selection !== undefined && (view.cachedBrowse.state === "loading" || !current);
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
  return { current, retain, invalidBrowse, pending, completed, failed, blocked: base.state !== "loaded" || pending || invalidBrowse || cachedBrowse.state === "failed" || failed };
}

function usePairHistory(range: ActivityRange, completed: Completed | undefined, browse: ActivityBrowse | null, sources: WorkflowSourcePolicy) {
  const { request: { client }, resource } = range;
  const pairScope = canonicalJsonStringify([browse?.metric ?? null, browse?.workflow ?? null, browse?.run ?? null, sources]);
  const { resource: pairResource, read: pair } = useActivityRead<Completed>(client, `activity-pair:${range.request.from}:${range.request.to}:${pairScope}`);
  useEffect(() => {
    const held = pairResource.snapshot().value;
    if (completed !== undefined && (held?.selection !== completed.selection || held.browse !== completed.browse)) pairResource.accept(completed);
  }, [completed, pairResource]);
  return pair.value?.resource === resource ? pair.value : undefined;
}

function useActivityExport(range: ActivityRange, blocked: boolean) {
  const { request, resource, selection } = range;
  const { client } = request;
  const admitted = { request, resource, selection, blocked };
  const latest = useRef(admitted);
  latest.current = admitted;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  return useCallback(async (signal?: AbortSignal) => {
    const stale = () => !mounted.current || latest.current.request !== request || latest.current.resource !== resource || latest.current.selection !== selection || latest.current.blocked;
    if (selection === undefined || client === undefined || stale()) throw refused();
    const download = await client.exportActivityPopulationCsv(selection, signal);
    if (stale() || signal?.aborted) throw refused();
    return download;
  }, [client, request, resource, selection]);
}

function activityData(range: ActivityRange, projected: ReturnType<typeof projectActivityPopulation> | undefined, displayed: ActivityPopulationSelection | undefined): ActivityViewState {
  const { base, request: { client, enabled } } = range;
  if (displayed === undefined && base.state === "failed") return { state: "unavailable", reason: activityFailureText(base.error) };
  if (!enabled || client === undefined) return { state: "unavailable", reason: ERROR_CATALOG.DASHBOARD_READ_FAILED.text };
  return projected === undefined ? { state: "loading" } : { state: "loaded", report: projected };
}

function refreshingRefusal({ settled, browseRequest }: ActivityBrowseState): ActivityDrilldownData | undefined {
  if (settled?.result?.state !== "unavailable") return undefined;
  const previous = settled.request;
  if (previous.request !== browseRequest.request || previous.authority !== browseRequest.authority
    || previous.browse !== browseRequest.browse || previous.sources !== browseRequest.sources) return undefined;
  return settled.result;
}

function browseData(view: ActivityBrowseState, state: ReturnType<typeof useBrowseView>, history: Completed | undefined): ActivityDrilldownData | undefined {
  if (history !== undefined) return history.browse;
  if (state.invalidBrowse) return { state: "unavailable", reason: ERROR_CATALOG.ACTIVITY_POPULATION_BROWSE_INVALID.text };
  if (state.failed) return view.cachedBrowse.value ?? view.settled?.result;
  if (state.pending && !state.current && !state.retain) return refreshingRefusal(view);
  return state.current || state.retain ? view.settled?.result : undefined;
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
  const pairHistory = usePairHistory(activityRange, state.completed, browse, sources);
  const history = !state.invalidBrowse && state.completed === undefined ? pairHistory : undefined;
  const exportCsv = useActivityExport(activityRange, state.blocked);
  const displayed = history?.selection ?? activityRange.selection ?? activityRange.held;
  const projected = useMemo(() => displayed === undefined ? undefined : projectActivityPopulation(displayed), [displayed]);
  return { data: activityData(activityRange, projected, displayed), browse: browseData(view, state, history), pending: state.pending,
    reading: enabled && client !== undefined && activityRange.base.state === "loading", exportReady: !state.blocked,
    notice: activityNotice(activityRange, view, state, history), exportCsv };
}
