import { useDashboardCommandBinding } from "./client-context.js";
import { useSettingsRead } from "./settings-read-model.js";
import { systemClock } from "../../rules/time/clock.js";
import { keptActivityRanges, subscribeRunData } from "./run-data-changes.js";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityPopulationBrowseSchema, type ActivityPopulationSelection, type ActivityPopulationBrowseResult, type ActivityPopulationRun } from "../../models/dashboard/activity-population.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../models/dashboard/projection.js";
import { ERROR_CATALOG, ErrorCatalogCodeSchema } from "../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { DashboardClientError } from "../client/errors.js";
import type { DashboardClient } from "../client/index.js";
import type { ActivityBrowse, ActivityDrilldownData, ActivityRunRecord } from "../surfaces/activity/activity-drilldown-model.js";
import type { ActivitySummary, ActivityViewState } from "../surfaces/activity/activity-view-model.js";
import type { ActivityDateRange } from "../surfaces/activity/activity-model.js";
import { readWorkflowSource, storedRunWorkflowSource, type WorkflowSourcePolicy } from "../app/workflow-sources.js";
import { readRunLogs, projectRunLogs } from "./run-wiring-adapter.js";
import type { AnalyticsData } from "../surfaces/activity/analytics-model.js";

export type ActivityClient = Pick<DashboardClient, "activityPopulation" | "readActivityPopulation" | "exportActivityPopulationCsv" | "dashboardDay" | "runDetail" | "runSection" | "artifactUrl">;
const outstanding = new Set(["queued", "running", "cancelling", "blocked", "awaiting-approval"]);
export function activityFailureText(error: unknown): string {
  const code = ErrorCatalogCodeSchema.safeParse(error instanceof DashboardClientError ? error.code : undefined);
  return ERROR_CATALOG[code.success ? code.data : "DASHBOARD_READ_FAILED"].text;
}
function refused(): DashboardClientError {
  return new DashboardClientError({ kind: "protocol", code: "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH", message: ERROR_CATALOG.ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH.text });
}
function workflowLabel(registration: ActivityPopulationSelection["report"]["workflows"][number]["registration"] | undefined): string {
  return registration?.state === "registered" ? registration.label : UNAVAILABLE_WORKFLOW_LABEL;
}
function runRecord(row: ActivityPopulationRun, selection: ActivityPopulationSelection): ActivityRunRecord {
  const registration = selection.report.workflows.find(workflow => workflow.workflowId === row.workflowId)?.registration;
  return { id: row.runId, displayId: row.runId, subject: row.title, day: row.day, workflowId: row.workflowId,
    workflowLabel: workflowLabel(registration),
    status: row.status === "done" ? "completed" : row.status,
    seconds: row.durationMs === null ? null : row.durationMs / 1000, attempt: row.attempt, readback: row.readback };
}

function projectAnalytics(selection: ActivityPopulationSelection): AnalyticsData {
  const { report } = selection;
  return {
    running: report.inFlightRuns,
    typicalSeconds: report.typicalMedian.medianMs.state === "present" ? report.typicalMedian.medianMs.value / 1000 : null,
    workflows: report.workflows.map(workflow => ({
      id: workflow.workflowId, label: workflowLabel(workflow.registration), ...workflow.outcomes,
      typicalSeconds: workflow.typicalMedian.medianMs.state === "present" ? workflow.typicalMedian.medianMs.value / 1000 : null,
      failedAt: workflow.failedAt.map(step => ({ label: step.state === "known" ? step.title : "Step not recorded", runs: step.runs })),
      days: workflow.days.map(day => ({ date: day.day, ...day.outcomes, seconds: day.typicalTime.medianMs.state === "present" ? day.typicalTime.medianMs.value / 1000 : null })),
    })),
    assistant: { messages: report.assistantMessages.days.map(row => ({ date: row.day, count: row.count })), actions: report.assistantActions.days.map(row => ({ date: row.day, proposed: row.proposed })) },
  };
}

export function projectActivityPopulation(selection: ActivityPopulationSelection): ActivitySummary {
  const { report, population } = selection;
  const completed = population.filter(row => row.status === "done");
  const workflows = report.workflows.map(workflow => {
    const timing = selection.successfulTiming.find(row => row.workflowId === workflow.workflowId);
    if (timing === undefined) throw new Error(ERROR_CATALOG.ACTIVITY_POPULATION_SOURCE_MISMATCH.text);
    return { id: workflow.workflowId, label: workflowLabel(workflow.registration),
      completed: population.filter(row => row.workflowId === workflow.workflowId && row.status === "done").length,
      outstanding: population.filter(row => row.workflowId === workflow.workflowId && outstanding.has(row.status)).length,
      failed: workflow.failed, total: workflow.runs,
      successfulTiming: { totalSeconds: timing.totalMs === null ? null : timing.totalMs / 1000, measured: timing.measured, unmeasured: timing.unmeasured } };
  });
  const knownReadback = completed.every(row => row.readback !== null);
  const failures = new Map<string, number>();
  for (const row of report.failures) failures.set(row.code, (failures.get(row.code) ?? 0) + row.runs);
  return { runs: population.map(row => runRecord(row, selection)), range: { from: report.from, to: report.to }, timeZone: report.volume.timeZone,
    total: population.length, completed: completed.length, outstanding: population.filter(row => outstanding.has(row.status)).length,
    running: population.filter(row => row.status === "running" || row.status === "cancelling").length,
    waiting: population.filter(row => ["queued", "blocked", "awaiting-approval"].includes(row.status)).length,
    failed: population.filter(row => row.status === "failed").length, terminal: report.terminalRuns,
    duration: { medianSeconds: report.durations.medianMs.state === "present" ? report.durations.medianMs.value / 1000 : null,
      longestSeconds: report.durations.longestMs.state === "present" ? report.durations.longestMs.value / 1000 : null,
      totalSeconds: report.durations.measuredRuns === 0 && report.durations.unmeasuredRuns > 0 ? null : report.durations.totalMs / 1000, measured: report.durations.measuredRuns, unmeasured: report.durations.unmeasuredRuns },
    failures: [...failures].map(([label, runs]) => ({ label, runs })),
    evidence: { verified: knownReadback ? completed.filter(row => row.readback === true).length : null, unread: knownReadback ? completed.filter(row => row.readback === false).length : null },
    workflows, durationWorkflows: workflows.map(row => ({ ...row, completed: row.successfulTiming.measured + row.successfulTiming.unmeasured })),
    transactions: report.ledger.systems.flatMap(row => ([{ id: `${row.system}:prod`, label: row.system, count: row.prod, environment: "production" as const }, { id: `${row.system}:test`, label: row.system, count: row.test, environment: "test" as const }])),
    volume: report.volume, analytics: projectAnalytics(selection) };
}

export async function projectActivityBrowse(client: ActivityClient, selection: ActivityPopulationSelection, result: ActivityPopulationBrowseResult, sources: WorkflowSourcePolicy, signal: AbortSignal): Promise<ActivityDrilldownData> {
  signal.throwIfAborted();
  const rows = result.rows.map(row => runRecord(row, selection));
  const selected = result.run;
  let run: ActivityRunRecord | undefined;
  if (selected !== null) {
    if (readWorkflowSource(selected.workflowId, sources) === "hidden") return { state: "unavailable", reason: ERROR_CATALOG.LOGS_UNAVAILABLE_TITLE.text };
    const day = await client.dashboardDay(selected.day);
    signal.throwIfAborted();
    const row = day.queueSurfaces.find(row => row.runId === selected.runId);
    if (row === undefined || row.workflowId !== selected.workflowId || row.attempt !== selected.attempt) throw refused();
    const source = storedRunWorkflowSource(row, sources);
    const metadata = { ...runRecord(selected, selection),
      ...(source === "unavailable" ? { workflowLabel: UNAVAILABLE_WORKFLOW_LABEL } : {}) };
    const logs = await readRunLogs(client, { row, workflowLabel: metadata.workflowLabel }, signal);
    run = { ...metadata, ...projectRunLogs(logs, client) };
  }
  const workflowId = result.identity.browse.workflow;
  const registration = selection.report.workflows.find(row => row.workflowId === workflowId)?.registration;
  return { state: "loaded", total: result.total, totalMatches: result.totalMatches, start: result.start, rows, run,
    workflowLabel: workflowId === undefined ? undefined : workflowLabel(registration) };
}

const unavailableActivityClient = {};
export function useActivityWiring(client: ActivityClient | undefined, range: ActivityDateRange, browse: ActivityBrowse | null, sources: WorkflowSourcePolicy, enabled: boolean) {
  const request = useMemo(() => ({ client, from: range.from, to: range.to, enabled }), [client, range.from, range.to, enabled]);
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
  /** The last settled report, shown while another range loads; a cold read, a refusal or new authority shows none. */
  const held = enabled && client !== undefined && selection === undefined && base.state !== "failed" && settledReport.current !== undefined && settledReport.current.authority === authority ? settledReport.current.selection : undefined;
  const browseKey = canonicalJsonStringify(browse === null ? null : JSON.parse(JSON.stringify(browse)));
  const browseInput = useMemo(() => enabled && browseKey !== "null" ? ActivityPopulationBrowseSchema.safeParse(JSON.parse(browseKey)) : undefined, [enabled, browseKey]);
  const browseRequest = useMemo(() => ({ request, selection, browse: browseKey, sources }), [request, selection, browseKey, sources]);
  const pairScope = canonicalJsonStringify([browse?.metric ?? null, browse?.workflow ?? null, browse?.run ?? null, sources]);
  const pairResource = useSettingsRead<{ resource: typeof resource; selection: ActivityPopulationSelection; browse: Extract<ActivityDrilldownData, { state: "loaded" }> }>(client ?? unavailableActivityClient, `activity-pair:${range.from}:${range.to}:${pairScope}`);
  const pair = useSyncExternalStore(pairResource.subscribe, pairResource.snapshot, pairResource.snapshot);
  const browseResource = useSettingsRead<ActivityDrilldownData>(client ?? unavailableActivityClient, `activity-browse:${selection?.snapshot.token ?? "none"}:${browseKey}:${canonicalJsonStringify(sources)}`);
  const cachedBrowse = useSyncExternalStore(browseResource.subscribe, browseResource.snapshot, browseResource.snapshot);
  const [observedBrowse, setSettled] = useState<{ request: typeof browseRequest; result?: ActivityDrilldownData; error?: unknown }>();
  const settled = observedBrowse?.request === browseRequest ? observedBrowse : cachedBrowse.value === undefined ? observedBrowse : { request: browseRequest, result: cachedBrowse.value };
  useEffect(() => {
    if (!enabled || client === undefined) return;
    const owner = [authority];
    const kept = keptActivityRanges.get(client, owner, rangeKey)?.value;
    if (kept !== undefined && resource.snapshot().value !== kept.selection) resource.accept(kept.selection);
    if (kept !== undefined && kept.readVersion === version && systemClock.monotonicMs() - kept.readAt < kept.lifetimeMs) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      // Strict Mode releases its probe mount before the request can start.
      if (controller.signal.aborted) return;
      const readAt = systemClock.monotonicMs();
      void resource.read(signal => client.activityPopulation(request.from, request.to, signal), "DASHBOARD_READ_FAILED", undefined, controller.signal).then(next => {
        keptActivityRanges.keep(client, owner, rangeKey, { value: { selection: next, revision, readVersion: version, readAt,
          lifetimeMs: Date.parse(next.snapshot.expiresAt) - Date.parse(next.snapshot.generatedAt) }, at: version });
      }, () => resource.snapshot());
    });
    return () => controller.abort();
  }, [client, enabled, request, resource, revision, version, authority, rangeKey]);
  useEffect(() => {
    if (!enabled || client === undefined || selection === undefined || browseInput?.success !== true) return;
    let active = true;
    void browseResource.read(async () => {
      const controller = new AbortController();
      const read = await client.readActivityPopulation(selection, browseInput.data, controller.signal);
      if (read.browse === null) throw refused();
      return projectActivityBrowse(client, selection, read.browse, sources, controller.signal);
    }, "DASHBOARD_READ_FAILED").then(result => { if (active) setSettled({ request: browseRequest, result }); }, error => {
      const entry = keptActivityRanges.get(client, [authority], rangeKey);
      if (entry !== undefined && entry.value.selection === selection) keptActivityRanges.keep(client, [authority], rangeKey, { ...entry, value: { ...entry.value, readAt: -Infinity } });
      if (active) setSettled({ request: browseRequest, error });
    });
    return () => { active = false; };
  }, [client, enabled, selection, browseInput, browseRequest, sources, browseResource, authority, rangeKey]);
  const current = settled?.request === browseRequest;
  const previousBrowse = settled?.request.browse === undefined ? null : JSON.parse(settled.request.browse) as ActivityBrowse | null;
  const retain = !current && settled?.result !== undefined && selection !== undefined && settled?.request.selection === selection && browse !== null && previousBrowse !== null
    && browse.run === undefined && previousBrowse.run === undefined && browse.metric === previousBrowse.metric && browse.workflow === previousBrowse.workflow;
  const invalidBrowse = browseInput?.success === false;
  const pending = browse !== null && !invalidBrowse && (base.state === "loading" || cachedBrowse.state === "loading" || !current && cachedBrowse.state !== "failed");
  const completed = useMemo(() => current && cachedBrowse.state === "loaded" && base.state === "loaded" && settled?.result?.state === "loaded" && selection !== undefined
    ? { resource, selection, browse: settled.result } : undefined, [current, cachedBrowse.state, base.state, settled?.result, selection, resource]);
  useEffect(() => {
    const held = pairResource.snapshot().value;
    if (completed !== undefined && (held?.selection !== completed.selection || held.browse !== completed.browse)) pairResource.accept(completed);
  }, [completed, pairResource]);
  const history = !invalidBrowse && completed === undefined && pair.value?.resource === resource ? pair.value : undefined;
  const displayed = history?.selection ?? selection ?? held;
  const projected = useMemo(() => displayed === undefined ? undefined : projectActivityPopulation(displayed), [displayed]);
  const data: ActivityViewState = displayed === undefined && base.state === "failed" ? { state: "unavailable", reason: activityFailureText(base.error) }
    : !enabled || client === undefined ? { state: "unavailable", reason: ERROR_CATALOG.DASHBOARD_READ_FAILED.text }
    : projected === undefined ? { state: "loading" } : { state: "loaded", report: projected };
  const browseData = history?.browse ?? (invalidBrowse ? { state: "unavailable" as const, reason: ERROR_CATALOG.ACTIVITY_POPULATION_BROWSE_INVALID.text } : current && "error" in settled ? cachedBrowse.value ?? { state: "unavailable" as const, reason: activityFailureText(settled.error) } : current || retain ? settled?.result : undefined);
  const blocked = base.state !== "loaded" || pending || invalidBrowse || cachedBrowse.state === "failed" || current && "error" in settled;
  const latest = useRef({ request, resource, selection, blocked }); latest.current = { request, resource, selection, blocked };
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const exportCsv = useCallback(async (signal?: AbortSignal) => {
    if (selection === undefined || client === undefined || !mounted.current || latest.current.request !== request || latest.current.resource !== resource || latest.current.selection !== selection || latest.current.blocked) throw refused();
    const download = await client.exportActivityPopulationCsv(selection, signal);
    if (!mounted.current || latest.current.request !== request || latest.current.resource !== resource || latest.current.selection !== selection || latest.current.blocked || signal?.aborted) throw refused();
    return download;
  }, [client, request, resource, selection]);
  return { data, browse: browseData, pending, reading: enabled && client !== undefined && base.state === "loading", exportReady: !blocked, notice: base.state === "failed" ? activityFailureText(base.error) : cachedBrowse.state === "failed" ? activityFailureText(cachedBrowse.error) : pending && (retain || history !== undefined) ? "Refreshing Analytics selection…" : "", exportCsv };
}
