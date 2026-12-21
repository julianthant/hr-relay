import { useDashboardCommandBinding } from "./client-context-model.js";
import { SettingsReadSuperseded, useSettingsRead, type SettingsRead, type SettingsReadInvalidation } from "./settings-read-model.js";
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
type BrowseRequest = { request: ActivityRequest; resource: SettingsRead<ActivityPopulationSelection>; selection: ActivityPopulationSelection | undefined; browse: string; sources: WorkflowSourcePolicy; reset: number };
type SettledBrowse = { request: BrowseRequest; result?: ActivityDrilldownData; error?: unknown };
type Completed = { resource: SettingsRead<ActivityPopulationSelection>; selection: ActivityPopulationSelection; browse: Extract<ActivityDrilldownData, { state: "loaded" }> };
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
function useActivityRange(client: ActivityClient | undefined, range: ActivityDateRange, enabled: boolean, attempt: number) {
  const request = useMemo<ActivityRequest>(() => ({ client, from: range.from, to: range.to, enabled }), [client, range.from, range.to, enabled]);
  const { resource, read: base, reset } = useActivityRead<ActivityPopulationSelection>(client, `activity:${range.from}:${range.to}`, "retain-deferred");
  const selection = enabled ? base.value : undefined;
  const activeClient = enabled ? client : undefined;
  const owner = useActivityOwner(client);
  const rangeKey = `${range.from}:${range.to}`;
  const revision = useMemo(() => {
    const kept = activeClient === undefined ? undefined : keptActivityRanges.get(activeClient, owner, rangeKey);
    return kept?.value.revision ?? { from: request.from, to: request.to, version: 0 };
  }, [activeClient, owner, rangeKey, request]);
  const subscribe = useCallback((listener: () => void) => activeClient === undefined
    ? () => undefined : subscribeRunData(activeClient, revision, () => { resource.invalidate(); listener(); }), [activeClient, resource, revision]);
  const snapshot = useCallback(() => revision.version, [revision]);
  const version = useSyncExternalStore(subscribe, snapshot, snapshot);
  const [settledReport, setSettledReport] = useState<{ owner: typeof owner; selection: ActivityPopulationSelection }>();
  const settled = enabled && settledReport?.owner === owner ? settledReport : undefined;
  const nextSettled = enabled && base.state === "loaded" && settled?.selection !== base.value ? { owner, selection: base.value } : settled;
  if (nextSettled !== settledReport) setSettledReport(nextSettled);
  const held = base.state === "failed" ? undefined : settled?.selection;
  useEffect(() => {
    if (activeClient === undefined) return;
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
  }, [activeClient, request, resource, revision, version, owner, rangeKey, attempt, reset]);
  return { request, resource, base, selection, owner, rangeKey, reset, held };
}
type ActivityRange = ReturnType<typeof useActivityRange>;
function useActivityBrowse(range: ActivityRange, browse: ActivityBrowse | null, sources: WorkflowSourcePolicy, attempt: number) {
  const { request, resource, selection, owner, rangeKey, reset } = range;
  const { client, enabled } = request;
  const browseKey = canonicalJsonStringify(browse === null ? null : JSON.parse(JSON.stringify(browse)));
  const browseInput = useMemo(() => enabled && browseKey !== "null" ? ActivityPopulationBrowseSchema.safeParse(JSON.parse(browseKey)) : undefined, [enabled, browseKey]);
  const { resource: browseResource, read: cachedBrowse } = useActivityRead<ActivityDrilldownData>(client, `activity-browse:${reset}:${selection?.snapshot.token ?? "none"}:${browseKey}:${canonicalJsonStringify(sources)}`, "defer");
  const browseRequest = useMemo<BrowseRequest>(() => ({ request, resource, selection, browse: browseKey, sources, reset }), [request, resource, selection, browseKey, sources, reset]);
  const [observedBrowse, setSettled] = useState<SettledBrowse>();
  const settled = cachedBrowse.state === "loaded" ? { request: browseRequest, result: cachedBrowse.value } : observedBrowse;
  const [retry, setRetry] = useState<{ attempt: number; target?: BrowseRequest }>({ attempt });
  if (retry.attempt !== attempt) setRetry({ attempt, target: browseRequest });
  const deliberate = retry.target === browseRequest;
  const canRead = range.base.state === "loaded" || deliberate;
  useEffect(() => {
    if (!canRead || client === undefined || selection === undefined || browseInput?.success !== true) return;
    let active = true;
    void browseResource.read(async signal => {
      const read = await client.readActivityPopulation(selection, browseInput.data, signal);
      if (read.browse === null) throw refused();
      return projectActivityBrowse(client, { selection, result: read.browse, sources }, signal);
    }, "DASHBOARD_READ_FAILED").then(result => { if (active) setSettled({ request: browseRequest, result }); }, error => {
      if (!active || error instanceof SettingsReadSuperseded) return;
      const entry = keptActivityRanges.get(client, owner, rangeKey);
      if (entry !== undefined && entry.value.selection === selection) keptActivityRanges.keep(client, owner, rangeKey, { ...entry, value: { ...entry.value, readAt: -Infinity } });
      setSettled({ request: browseRequest, error, result: { state: "unavailable", reason: activityFailureText(error) } });
    });
    return () => { active = false; };
  }, [client, canRead, selection, browseInput, browseRequest, sources, browseResource, owner, rangeKey, attempt]);
  return { browseInput, browseRequest, cachedBrowse, settled, deliberate };
}
type ActivityBrowseState = ReturnType<typeof useActivityBrowse>;
function sameBrowseScope(previous: BrowseRequest, current: BrowseRequest): boolean {
  return previous.request === current.request && previous.resource === current.resource && previous.sources === current.sources;
}
function retainedBrowse(settled: SettledBrowse | undefined, current: BrowseRequest, browse: ActivityBrowse | null): boolean {
  if (settled?.result === undefined || "error" in settled || current.selection === undefined || settled.request.selection !== current.selection
    || browse === null || !sameBrowseScope(settled.request, current)) return false;
  const previous = JSON.parse(settled.request.browse) as ActivityBrowse | null;
  return previous !== null && browse.run === undefined && previous.run === undefined && browse.metric === previous.metric && browse.workflow === previous.workflow;
}
function browsePending(range: ActivityRange, view: ActivityBrowseState, current: boolean, browse: ActivityBrowse | null): boolean {
  if (browse === null || view.browseInput?.success === false) return false;
  if (range.base.state === "failed") return view.deliberate && view.cachedBrowse.state === "loading";
  if (range.base.state === "loading") return true;
  return range.selection !== undefined && (view.cachedBrowse.state === "loading" || !current);
}
function useBrowseView(range: ActivityRange, view: ActivityBrowseState, browse: ActivityBrowse | null) {
  const { base, selection, resource } = range;
  const { browseInput, browseRequest, cachedBrowse, settled } = view;
  const current = settled?.request === browseRequest;
  const retain = !current && retainedBrowse(settled, browseRequest, browse);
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
  const { resource: pairResource, read: pair } = useActivityRead<Completed>(client, `activity-pair:${range.request.from}:${range.request.to}:${pairScope}`, "retain");
  useEffect(() => {
    const held = pairResource.snapshot().value;
    if (completed !== undefined && (held?.selection !== completed.selection || held.browse !== completed.browse)) pairResource.accept(completed);
  }, [completed, pairResource]);
  return range.request.enabled && pair.value?.resource === resource ? pair.value : undefined;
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
    const reset = resource.stale();
    const stale = () => !mounted.current || latest.current.request !== request || latest.current.resource !== resource || latest.current.selection !== selection
      || latest.current.blocked || resource.snapshot().state !== "loaded" || resource.stale() !== reset;
    if (selection === undefined || client === undefined || stale()) throw refused();
    const download = await client.exportActivityPopulationCsv(selection, signal);
    if (stale() || signal?.aborted) throw refused();
    return download;
  }, [client, request, resource, selection]);
}
function activityData(range: ActivityRange, projected: ReturnType<typeof projectActivityPopulation> | undefined): ActivityViewState {
  const { base, request: { client, enabled } } = range;
  if (!enabled || client === undefined) return { state: "unavailable", reason: ERROR_CATALOG.DASHBOARD_READ_FAILED.text };
  const refusal = base.state === "failed" ? base : base.state === "loading" ? base.refusal : undefined;
  if (projected === undefined && refusal !== undefined) return { state: "unavailable", reason: activityFailureText(refusal.error) };
  return projected === undefined ? { state: "loading" } : { state: "loaded", report: projected };
}
function refreshingRefusal({ settled, browseRequest }: ActivityBrowseState): ActivityDrilldownData | undefined {
  if (settled?.result?.state !== "unavailable") return undefined;
  const previous = settled.request;
  if (!sameBrowseScope(previous, browseRequest) || previous.browse !== browseRequest.browse) return undefined;
  return settled.result;
}
function browseData(view: ActivityBrowseState, state: ReturnType<typeof useBrowseView>, history: Completed | undefined, populationFailed: boolean): ActivityDrilldownData | undefined {
  if (history !== undefined) return history.browse;
  if (state.invalidBrowse) return { state: "unavailable", reason: ERROR_CATALOG.ACTIVITY_POPULATION_BROWSE_INVALID.text };
  if (state.failed) return view.cachedBrowse.value ?? view.settled?.result;
  if (state.current || state.retain) return view.settled?.result;
  return state.pending || (populationFailed && view.settled?.request.selection === view.browseRequest.selection) ? refreshingRefusal(view) : undefined;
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
  const history = !state.invalidBrowse && (activityRange.base.state !== "loaded" || view.cachedBrowse.state !== "loaded") ? pairHistory : undefined;
  const exportCsv = useActivityExport(activityRange, state.blocked);
  const displayed = history?.selection ?? activityRange.selection ?? activityRange.held;
  const projected = useMemo(() => displayed === undefined ? undefined : projectActivityPopulation(displayed), [displayed]);
  return { data: activityData(activityRange, projected), browse: browseData(view, state, history, activityRange.base.state === "failed"), pending: state.pending,
    reading: enabled && client !== undefined && activityRange.base.state === "loading", exportReady: !state.blocked,
    notice: activityNotice(activityRange, view, state, history), exportCsv, owner: activityRange.resource };
}
