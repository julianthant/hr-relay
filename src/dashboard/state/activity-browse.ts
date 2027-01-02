import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { ActivityClient } from "./activity-periods.js";
import type { ActivityPopulationBrowse, ActivityPopulationBrowseResult, ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import { activityWorkflowLabel } from "../../rules/activity/activity-stats.js";
import { isTerminalQueueStatus, UNAVAILABLE_WORKFLOW_LABEL, type QueueSurfaceWire } from "../../models/dashboard/projection.js";
import { ERROR_CATALOG, ErrorCatalogCodeSchema } from "../../models/failures/error-catalog.js";
import { DashboardClientError } from "../client/errors.js";
import type { ActivityDrilldownData, ActivityRunRecord } from "../surfaces/activity/activity-drilldown-model.js";
import type { RunSummary } from "../surfaces/run-detail/data/run-data-model.js";
import { readWorkflowSource, storedRunWorkflowSource, type WorkflowSourcePolicy } from "../app/workflow-sources.js";
import { SettingsReadSuperseded } from "./settings-read-model.js";
import { readRunLogs } from "./run-log-adapter.js";
import { projectRunLogs } from "./run-wiring-adapter.js";
import { runRecord } from "./activity-population.js";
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
  readonly current?: () => boolean;
}

function browseSummary({ facts, status }: QueueSurfaceWire, workflowUnavailable: boolean): RunSummary {
  const ended = isTerminalQueueStatus(status);
  return facts.state === "present" ? { facts: facts.value, ended } : { facts: [], factsUnavailable: workflowUnavailable, ended };
}

function requireSelection(current: ActivityBrowseRead["current"]): void {
  if (current?.() === false) throw new SettingsReadSuperseded();
}

function selectedLogReads(client: ActivityBrowseClient, current: ActivityBrowseRead["current"], signal: AbortSignal): Pick<ActivityBrowseClient, "runSection" | "runDetail"> {
  const owned = () => {
    signal.throwIfAborted();
    requireSelection(current);
    return client;
  };
  return {
    runSection: (...args) => owned().runSection(...args),
    runDetail: (...args) => owned().runDetail(...args),
  };
}

export async function projectActivityBrowse(client: ActivityBrowseClient, { selection, result, sources, current }: ActivityBrowseRead, signal: AbortSignal): Promise<ActivityDrilldownData> {
  signal.throwIfAborted();
  const rows = result.rows.map(row => runRecord(row, selection));
  const selected = result.run;
  let run: ActivityRunRecord | undefined;
  if (selected !== null) {
    if (readWorkflowSource(selected.workflowId, sources) === "hidden") return { state: "unavailable", reason: ERROR_CATALOG.LOGS_UNAVAILABLE_TITLE.text };
    const day = await client.dashboardDay(selected.day, signal, async () => requireSelection(current));
    signal.throwIfAborted();
    const row = day.queueSurfaces.find(row => row.runId === selected.runId);
    if (row === undefined || row.workflowId !== selected.workflowId || row.attempt !== selected.attempt) throw refused();
    const source = storedRunWorkflowSource(row, sources);
    const metadata = { ...runRecord(selected, selection),
      ...(source === "unavailable" ? { workflowLabel: UNAVAILABLE_WORKFLOW_LABEL } : {}) };
    const logs = await readRunLogs(selectedLogReads(client, current, signal), { row, workflowLabel: metadata.workflowLabel }, signal);
    run = { ...metadata, summary: browseSummary(row, source === "unavailable"), ...projectRunLogs(logs, client) };
  }
  const workflowId = result.identity.browse.workflow;
  const registration = selection.report.workflows.find(row => row.workflowId === workflowId)?.registration;
  return { state: "loaded", total: result.total, totalMatches: result.totalMatches, start: result.start, rows, run,
    workflowLabel: workflowId === undefined ? undefined : activityWorkflowLabel(registration) };
}

function reportContents({ report }: ActivityPopulationSelection) {
  return canonicalJsonStringify({ ...report, generatedAt: null, snapshot: null });
}

function equivalentPopulation(previous: ActivityPopulationSelection, next: ActivityPopulationSelection) {
  const before = previous.snapshot;
  const after = next.snapshot;
  return before.sourceIdentity === after.sourceIdentity && before.from === after.from && before.to === after.to
    && after.authorityGeneration > before.authorityGeneration && after.token !== before.token
    && before.populationDigest === after.populationDigest && reportContents(previous) === reportContents(next);
}

async function selectPopulation(client: ActivityClient, selection: ActivityPopulationSelection, browse: ActivityPopulationBrowse,
  { signal, current }: { signal: AbortSignal; current: () => boolean }) {
  try {
    const { browse: result } = await client.readActivityPopulation(selection, browse, signal);
    return { selection, browse: result };
  } catch (error) {
    if (!(error instanceof DashboardClientError) || error.kind !== "http" || error.status !== 409
      || error.code !== "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH") throw error;
    signal.throwIfAborted();
    requireSelection(current);
    const { from, to } = selection.snapshot;
    const fresh = await client.activityPopulation(from, to, signal);
    signal.throwIfAborted();
    requireSelection(current);
    if (!equivalentPopulation(selection, fresh)) throw error;
    const { browse: result } = await client.readActivityPopulation(fresh, browse, signal);
    return { selection: fresh, browse: result };
  }
}

export async function readSelectedBrowse(client: ActivityClient, selection: ActivityPopulationSelection, browse: ActivityPopulationBrowse,
  input: { signal: AbortSignal; current: () => boolean; sources: WorkflowSourcePolicy }) {
  const read = await selectPopulation(client, selection, browse, input);
  input.signal.throwIfAborted();
  requireSelection(input.current);
  if (read.browse === null) throw refused();
  const data = await projectActivityBrowse(client, { ...input, selection: read.selection, result: read.browse }, input.signal);
  return { selection: read.selection, data };
}
