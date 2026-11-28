import { createHash, randomBytes } from "node:crypto";
import { collectSuccessfulActivityTiming } from "./activity-timing.js";
import { ActivityPopulationRangeSchema, ActivityPopulationIdentitySchema, ActivityPopulationRunSchema, ActivitySuccessfulTimingSchema, ActivityPopulationBrowseSchema, ActivityPopulationBrowseResultSchema, type ActivityPopulationRun, type ActivityPopulationSelection, type ActivityPopulationBrowseResult, type ActivityPopulationSelectedRead, type ActivityPopulationExport } from "../../../models/dashboard/activity-population.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { spreadsheetCsvRow } from "../exports/spreadsheet-csv.js";
import { activityReportCsv, activityReportCsvFileName } from "./activity-export.js";
import { ACTIVITY_SNAPSHOT_LIFETIME_MS, createActivitySelectionService, createActivitySnapshotSigner } from "./activity-selection.js";
import { activitySummaryChunks, finishActivityRead, queryActivitySummaries } from "./activity-summaries.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { Clock } from "../../../rules/time/clock.js";
import { ERROR_CATALOG, type ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import { dashboardReadSlice } from "../../storage/sqlite/dashboard-read-slice.js";

export class ActivityPopulationError extends Error {
  constructor(readonly code: Extract<ErrorCatalogCode, `ACTIVITY_POPULATION_${string}`>) {
    super(ERROR_CATALOG[code].text);
    this.name = "ActivityPopulationError";
  }
}

const nameOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
function* browseSelection(selection: ActivityPopulationSelection, input: unknown, chunked: boolean): Generator<void, ActivityPopulationBrowseResult, void> {
  const parsed = ActivityPopulationBrowseSchema.safeParse(input);
  if (!parsed.success) throw new ActivityPopulationError("ACTIVITY_POPULATION_BROWSE_INVALID");
  const browse = parsed.data;
  const terms = browse.query?.trim().toLocaleLowerCase("en").split(/\s+/u).filter(Boolean) ?? [];
  const check = dashboardReadSlice(chunked);
  const matches: ActivityPopulationRun[] = [];
  let workflowAvailable = browse.workflow === undefined, total = 0;
  let selectedRun: ActivityPopulationRun | null = null;
  for (const row of selection.population) {
    yield* check();
    if (browse.workflow !== undefined && row.workflowId !== browse.workflow) continue;
    workflowAvailable = true;
    const included = browse.metric === "completed" ? row.status === "done" : browse.metric === "failed" ? row.status === "failed"
      : browse.metric === "timed" ? row.status === "done" && row.parentRunId === null && row.durationMs !== null
        : ["queued", "running", "cancelling", "blocked", "awaiting-approval"].includes(row.status);
    if (!included) continue;
    total++;
    const text = `${row.title} ${row.runId}`.toLocaleLowerCase("en");
    if (!terms.every(term => text.includes(term))) continue;
    matches.push(row);
    if (row.runId === browse.run) selectedRun = row;
  }
  if (!workflowAvailable) throw new ActivityPopulationError("ACTIVITY_POPULATION_WORKFLOW_UNAVAILABLE");
  if (chunked) yield;
  const sort = browse.sort;
  if (sort !== undefined) matches.sort((a, b) => {
    if (sort.column === "duration") {
      if (a.durationMs === null && b.durationMs !== null) return 1;
      if (b.durationMs === null && a.durationMs !== null) return -1;
    }
    const order = sort.column === "name" ? nameOrder.compare(a.title, b.title) : a.durationMs === null || b.durationMs === null ? 0 : a.durationMs - b.durationMs;
    return (sort.direction === "ascending" ? order : -order) || nameOrder.compare(a.runId, b.runId);
  });
  if (browse.page > Math.max(0, Math.ceil(matches.length / 20) - 1)) throw new ActivityPopulationError("ACTIVITY_POPULATION_PAGE_UNAVAILABLE");
  if (browse.run !== undefined && selectedRun === null) throw new ActivityPopulationError("ACTIVITY_POPULATION_RUN_UNAVAILABLE");
  const identity = { from: selection.report.from, to: selection.report.to, token: selection.snapshot.token, browse };
  const start = browse.page * 20;
  return ActivityPopulationBrowseResultSchema.parse({ identity: { ...identity, digest: sha256Hex(canonicalJsonStringify(identity)) }, total,
    totalMatches: matches.length, start, rows: matches.slice(start, start + 20), run: selectedRun });
}

export function createActivityPopulationService(input: {
  database: AuthorityDatabase; clock: Pick<Clock, "now" | "nowMs">;
  /** One key signs both the report and the population tokens, so a read lane can issue and validate them for this runtime. */
  signingKey?: Uint8Array;
  sourceIdentity?: string;
  descriptors: Parameters<typeof queryActivitySummaries>[2]["descriptors"];
  ledger: Parameters<typeof queryActivitySummaries>[2]["ledger"];
}) {
  const { database, clock } = input;
  const signingKey = input.signingKey ?? randomBytes(32);
  type VisitSummary = NonNullable<Parameters<typeof queryActivitySummaries>[3]>;
  const reports = createActivitySelectionService<VisitSummary>({ database, clock, signingKey,
    ...(input.sourceIdentity === undefined ? {} : { sourceIdentity: input.sourceIdentity }),
    read: (from, to, generatedAt, visit) => queryActivitySummaries(database, { from, to, generatedAt }, input, visit),
    chunks: (from, to, generatedAt, visit) => activitySummaryChunks(database, { from, to, generatedAt }, input, visit),
  });
  const signer = createActivitySnapshotSigner(ActivityPopulationIdentitySchema, "ap1", clock, signingKey);
  const retained = new Map<string, ActivityPopulationSelection>();
  let retainedPosition: ReturnType<AuthorityDatabase["runSummaryReadPosition"]>;
  function* read(rangeInput: unknown, token: { encoded: unknown } | undefined, chunked: boolean): Generator<void, ActivityPopulationSelection, void> {
    const selected = token === undefined ? undefined : signer.decode(token.encoded);
    const bounds = ActivityPopulationRangeSchema.safeParse(rangeInput);
    if (!bounds.success) throw new ActivityPopulationError("ACTIVITY_POPULATION_RANGE_INVALID");
    const { from, to } = bounds.data;
    const position = database.runSummaryReadPosition();
    if (retainedPosition?.authorityGeneration !== position?.authorityGeneration
      || retainedPosition?.searchState !== position?.searchState
      || retainedPosition?.schemaCookie !== position?.schemaCookie
      || retainedPosition?.changeLogSeq !== position?.changeLogSeq) {
      retainedPosition = position;
      retained.clear();
    }
    const range = `${from}/${to}`;
    const cached = retained.get(range);
    const minimumLifeMs = token === undefined ? ACTIVITY_SNAPSHOT_LIFETIME_MS / 2 : 0;
    if (cached !== undefined && Date.parse(cached.snapshot.expiresAt) > clock.nowMs() + minimumLifeMs
      && (token === undefined || token.encoded === cached.snapshot.token)
      && cached.snapshot.sourceIdentity === (input.sourceIdentity ?? database.getSourceDatabaseIdentity())) return cached;

    const population: ActivityPopulationRun[] = [];
    const seen = new Set<string>();
    const timing = collectSuccessfulActivityTiming();
    const digest = createHash("sha256").update('{"population":[');
    const addToPopulation: VisitSummary = row => {
      if (row.shape === "operation-member" || seen.has(row.runId)) throw new ActivityPopulationError("ACTIVITY_POPULATION_SOURCE_MISMATCH");
      const parsed = Object.freeze(ActivityPopulationRunSchema.parse(row));
      if (population.length > 0) digest.update(",");
      digest.update(canonicalJsonStringify(parsed));
      seen.add(parsed.runId);
      population.push(parsed);
      timing.observe(parsed);
    };
    const report = chunked
      ? yield* (selected === undefined ? reports.readChunks(from, to, addToPopulation) : reports.readSelectedChunks(from, to, selected.reportToken, addToPopulation))
      : selected === undefined ? reports.read(from, to, addToPopulation) : reports.readSelected(from, to, selected.reportToken, addToPopulation);
    if (population.length !== report.totalRuns) throw new ActivityPopulationError("ACTIVITY_POPULATION_SOURCE_MISMATCH");
    const successfulTiming = [];
    const check = dashboardReadSlice(chunked);
    digest.update('],"successfulTiming":[');
    for (const { workflowId } of report.workflows) {
      const totals = Object.freeze(ActivitySuccessfulTimingSchema.parse(timing.read(workflowId)));
      if (successfulTiming.length > 0) digest.update(",");
      digest.update(canonicalJsonStringify(totals));
      successfulTiming.push(totals);
      yield* check();
    }
    const populationDigest = digest.update("]}").digest("hex");
    if (selected !== undefined && populationDigest !== selected.populationDigest) throw new ActivityPopulationError("ACTIVITY_POPULATION_CONTENT_MISMATCH");
    const { token: reportToken, ...reportIdentity } = report.snapshot;
    const identity = ActivityPopulationIdentitySchema.parse({ ...reportIdentity, reportToken, populationDigest });
    const selection: ActivityPopulationSelection = { report, population, successfulTiming, snapshot: { ...identity, token: signer.encode(identity) } };
    if (position !== undefined && selected === undefined) {
      retained.delete(range);
      if (retained.size === 4) {
        const oldest = retained.keys().next();
        if (!oldest.done) retained.delete(oldest.value);
      }
      Object.freeze(population);
      Object.freeze(successfulTiming);
      deepFreeze(report);
      Object.freeze(selection.snapshot);
      retained.set(range, Object.freeze(selection));
    }
    return selection;
  }
  function* readSelected(range: unknown, token: unknown, browse: unknown, chunked: boolean): Generator<void, ActivityPopulationSelectedRead, void> {
    const selection = yield* read(range, { encoded: token }, chunked);
    if (chunked) yield;
    return { selection, browse: browse === undefined ? null : yield* browseSelection(selection, browse, chunked) };
  }
  function* exportSelected(range: unknown, token: unknown, chunked: boolean): Generator<void, ActivityPopulationExport, void> {
    const selection = yield* read(range, { encoded: token }, chunked);
    if (chunked) yield;
    const check = dashboardReadSlice(chunked);
    const rows = [spreadsheetCsvRow(["Complete selected run population"]), spreadsheetCsvRow(["Population digest", selection.snapshot.populationDigest]), spreadsheetCsvRow(["Run id", "Workflow id", "Title", "Attempt", "Day", "Queue status", "Terminal", "Duration (ms)", "Read back", "Parent run id", "Shape", "Receipt result", "Warning count"])];
    for (const row of selection.population) {
      rows.push(spreadsheetCsvRow([row.runId, row.workflowId, row.title, row.attempt, row.day, row.status, row.terminal, row.durationMs === null ? "Unavailable" : row.durationMs, row.readback === null ? "Unavailable" : row.readback, row.parentRunId === null ? "" : row.parentRunId, row.shape, row.receiptResult === null ? "Unavailable" : row.receiptResult, row.warningCount === null ? "Unavailable" : row.warningCount]));
      yield* check();
    }
    const timing = [spreadsheetCsvRow(["Successful run timing"]), spreadsheetCsvRow(["Workflow id", "Total (ms)", "Measured", "Unmeasured"]),
      ...selection.successfulTiming.map(row => spreadsheetCsvRow([row.workflowId, row.totalMs === null ? "Unavailable" : row.totalMs, row.measured, row.unmeasured]))];
    return { selection, filename: activityReportCsvFileName(selection.report), mediaType: "text/csv; charset=utf-8", csv: `${activityReportCsv(selection.report)}\r\n${rows.join("\r\n")}\r\n\r\n${timing.join("\r\n")}\r\n` };
  }
  const inSnapshot = <Result>(work: Generator<void, Result, void>) => database.withAuthorityReadSnapshot(() => finishActivityRead(work));
  return Object.freeze({
    reports,
    read: (range: unknown) => inSnapshot(read(range, undefined, false)),
    readSelected: (range: unknown, token: unknown, browse?: unknown) => inSnapshot(readSelected(range, token, browse, false)),
    exportSelected: (range: unknown, token: unknown) => inSnapshot(exportSelected(range, token, false)),
    readChunks: (range: unknown) => read(range, undefined, true),
    readSelectedChunks: (range: unknown, token: unknown, browse?: unknown) => readSelected(range, token, browse, true),
    exportSelectedChunks: (range: unknown, token: unknown) => exportSelected(range, token, true),
  });
}
type Awaitable<T> = T | Promise<T>;
/** What the population routes serve: answered now on the request thread, or later from a read lane. */
export interface ActivityPopulationService {
  /** A lane answers the two reads with the served body, built and validated there. */
  read(range: unknown): ActivityPopulationSelection | Promise<string>;
  readSelected(range: unknown, token: unknown, browse?: unknown): ActivityPopulationSelectedRead | Promise<string>;
  exportSelected(range: unknown, token: unknown): Awaitable<Omit<ActivityPopulationExport, "selection">>;
}
