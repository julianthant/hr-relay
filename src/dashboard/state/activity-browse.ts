import type { ActivityPopulationBrowse, ActivityPopulationBrowseResult, ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import { activityWorkflowLabel } from "../../rules/activity/activity-stats.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../models/dashboard/projection.js";
import { ERROR_CATALOG, ErrorCatalogCodeSchema } from "../../models/failures/error-catalog.js";
import { DashboardClientError } from "../client/errors.js";
import type { ActivityDrilldownData, ActivityRunRecord } from "../surfaces/activity/activity-drilldown-model.js";
import { readWorkflowSource, storedRunWorkflowSource, type WorkflowSourcePolicy } from "../app/workflow-sources.js";
import { readRunLogs } from "./run-log-adapter.js";
import { projectRunLogs } from "./run-wiring-adapter.js";
import { SettingsReadSuperseded, type SettingsRead } from "./settings-read-model.js";
import { runRecord } from "./activity-population.js";
import { subscribeRunData } from "./run-data-changes.js";
import type { DashboardClient } from "../client/index.js";

type ActivityBrowseClient = Pick<DashboardClient, "dashboardDay" | "runDetail" | "runSection" | "artifactUrl">;

export function refused(): DashboardClientError {
  return new DashboardClientError({ kind: "protocol", code: "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH", message: ERROR_CATALOG.ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH.text });
}

export function activityFailureText(error: unknown): string {
  const code = ErrorCatalogCodeSchema.safeParse(error instanceof DashboardClientError ? error.code : undefined);
  return ERROR_CATALOG[code.success ? code.data : "DASHBOARD_READ_FAILED"].text;
}

export function browseFailure(error: unknown): ActivityDrilldownData {
  const outsideResult = error instanceof DashboardClientError && error.code === "ACTIVITY_POPULATION_PAGE_UNAVAILABLE";
  return { state: "unavailable", reason: activityFailureText(error), ...(outsideResult ? { outsideResult } : {}) };
}

interface ActivityBrowseRead {
  readonly selection: ActivityPopulationSelection;
  readonly result: ActivityPopulationBrowseResult;
  readonly sources: WorkflowSourcePolicy;
}

export async function projectActivityBrowse(client: ActivityBrowseClient, { selection, result, sources }: ActivityBrowseRead, signal: AbortSignal): Promise<ActivityDrilldownData> {
  signal.throwIfAborted();
  const rows = result.rows.map(row => runRecord(row, selection));
  const selected = result.run;
  let run: ActivityRunRecord | undefined;
  if (selected !== null) {
    if (readWorkflowSource(selected.workflowId, sources) === "hidden") return { state: "unavailable", reason: ERROR_CATALOG.LOGS_UNAVAILABLE_TITLE.text };
    const day = await client.dashboardDay(selected.day, signal);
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
    workflowLabel: workflowId === undefined ? undefined : activityWorkflowLabel(registration) };
}

export type BrowseResult = { selection: ActivityPopulationSelection; data: ActivityDrilldownData };
type BrowseClient = ActivityBrowseClient & Pick<DashboardClient, "readActivityPopulation">;
type BrowseFlight = { resource: SettingsRead<BrowseResult>; base: object; controller: AbortController; pending: Promise<BrowseResult> };
const refreshes = new WeakMap<BrowseClient, BrowseFlight>();

interface BrowseOptions {
  selection: ActivityPopulationSelection;
  browse: ActivityPopulationBrowse;
  sources: WorkflowSourcePolicy;
  refresh: boolean;
  current: () => boolean;
  settle: (result: ActivityDrilldownData) => void;
  expire: () => void;
}

async function readBrowse(client: BrowseClient, options: BrowseOptions, signal: AbortSignal): Promise<BrowseResult> {
  const { selection, browse, sources, current } = options;
  const read = await client.readActivityPopulation(selection, browse, signal);
  if (!current()) throw new SettingsReadSuperseded();
  if (read.browse === null) throw refused();
  const data = await projectActivityBrowse(client, { selection, result: read.browse, sources }, signal);
  if (!current()) throw new SettingsReadSuperseded();
  return { selection, data };
}

function startBrowse(client: BrowseClient, resource: SettingsRead<BrowseResult>, base: object, options: BrowseOptions): BrowseFlight {
  const controller = new AbortController();
  const pending = resource.read(signal => readBrowse(client, options, signal), "DASHBOARD_READ_FAILED", undefined, controller.signal);
  const flight = { resource, base, controller, pending };
  if (options.refresh) {
    refreshes.set(client, flight);
    const { from, to } = options.selection.report;
    const unsubscribe = subscribeRunData(client, { from, to, version: 0 }, () => controller.abort());
    const release = () => {
      unsubscribe();
      controller.signal.removeEventListener("abort", release);
      if (refreshes.get(client) === flight) refreshes.delete(client);
    };
    controller.signal.addEventListener("abort", release, { once: true });
    void pending.then(release, release);
  }
  void pending.catch((error: unknown) => {
    if (!(error instanceof SettingsReadSuperseded) && !controller.signal.aborted && options.current()) options.expire();
  });
  return flight;
}

export function watchActivityBrowse(client: BrowseClient, resource: SettingsRead<BrowseResult>, base: object, options?: BrowseOptions) {
  const held = refreshes.get(client);
  if (held && (held.resource !== resource || held.base !== base || held.controller.signal.aborted || !options)) {
    held.controller.abort();
    refreshes.delete(client);
  }
  if (!options) return;
  const observer = new AbortController();
  const run = options.browse.run !== undefined;
  let controller: AbortController | undefined;
  const visible = () => {
    if (observer.signal.aborted || !options.current()) return;
    const pending = refreshes.get(client);
    if (!pending && document.visibilityState === "hidden") {
      controller?.abort();
      document.addEventListener("visibilitychange", visible, { once: true, signal: observer.signal });
      return;
    }
    const flight = pending ?? startBrowse(client, resource, base, options);
    controller = flight.controller;
    if (run) document.addEventListener("visibilitychange", visible, { once: true, signal: observer.signal });
    const active = () => !observer.signal.aborted && !flight.controller.signal.aborted && options.current();
    void flight.pending.then(
      value => { if (active()) options.settle(value.data); },
      (error: unknown) => { if (active() && !(error instanceof SettingsReadSuperseded)) options.settle(browseFailure(error)); },
    ).finally(() => {
      if (!flight.controller.signal.aborted) document.removeEventListener("visibilitychange", visible);
    });
  };
  queueMicrotask(visible);
  return () => {
    observer.abort();
    if (!options.refresh || !options.current() || resource.snapshot().state !== "loading") controller?.abort();
  };
}
