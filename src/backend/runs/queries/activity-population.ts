import { createHash, randomBytes } from "node:crypto";
import { collectSuccessfulActivityTiming } from "./activity-timing.js";
import { ActivityPopulationRangeSchema, ActivityPopulationIdentitySchema, ActivityPopulationRunSchema, ActivitySuccessfulTimingSchema, ActivityPopulationBrowseSchema, ActivityPopulationBrowseResultSchema, type ActivityPopulationRun, type ActivityPopulationSelection, type ActivityPopulationBrowseResult, type ActivityPopulationSelectedRead, type ActivityPopulationExport } from "../../../models/dashboard/activity.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { spreadsheetCsvRow } from "../exports/spreadsheet-csv.js";
import { activityReportCsv, activityReportCsvFileName } from "./activity-export.js";
import { ACTIVITY_SNAPSHOT_LIFETIME_MS, createActivitySelectionService, createActivitySnapshotSigner } from "./activity-selection.js";
import { activitySummaryChunks, finishActivityRead, queryActivitySummaries } from "./activity-summaries.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { Clock } from "../../../rules/time/clock.js";
import { CatalogedError } from "../../../models/failures/cataloged-error.js";
import type { ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import { dashboardReadSlice } from "../../storage/sqlite/dashboard-read-slice.js";

function populationDisposition(code: string) {
  if (code === "ACTIVITY_POPULATION_RANGE_INVALID" || code === "ACTIVITY_POPULATION_BROWSE_INVALID") return "invalid";
  return code === "ACTIVITY_POPULATION_SOURCE_MISMATCH" ? "failed" : "refused";
}

export class ActivityPopulationError extends CatalogedError<Extract<ErrorCatalogCode, `ACTIVITY_POPULATION_${string}`>> {
  constructor(code: Extract<ErrorCatalogCode, `ACTIVITY_POPULATION_${string}`>) {
    super(code, { disposition: populationDisposition(code), retryable: false, wireText: "message" });
    this.name = "ActivityPopulationError";
  }
}

const nameOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

type Browse = ReturnType<typeof ActivityPopulationBrowseSchema.parse>;

function includedInMetric(row: ActivityPopulationRun, browse: Browse) {
  return browse.metric === "completed" ? row.status === "done" : browse.metric === "failed" ? row.status === "failed"
    : browse.metric === "timed" ? row.status === "done" && row.parentRunId === null && row.durationMs !== null
      : ["queued", "running", "cancelling", "blocked", "awaiting-approval", "interrupted"].includes(row.status);
}

function populationOrder(population: ActivityPopulationRun[], sort: NonNullable<Browse["sort"]>) {
  return (left: number, right: number) => {
    const a = population[left], b = population[right];
    if (sort.column === "duration") {
      if (a.durationMs === null && b.durationMs !== null) return 1;
      if (b.durationMs === null && a.durationMs !== null) return -1;
    }
    const order = sort.column === "name" ? nameOrder.compare(a.title, b.title) : a.durationMs === null || b.durationMs === null ? 0 : a.durationMs - b.durationMs;
    return (sort.direction === "ascending" ? order : -order) || nameOrder.compare(a.runId, b.runId) || left - right;
  };
}

function retainMatch(heap: number[], index: number, limit: number, compare: ReturnType<typeof populationOrder>) {
  if (heap.length < limit) {
    let child = heap.length;
    while (child > 0) {
      const parent = Math.floor((child - 1) / 2);
      if (compare(heap[parent], index) >= 0) break;
      heap[child] = heap[parent];
      child = parent;
    }
    heap[child] = index;
    return;
  }
  if (compare(index, heap[0]) >= 0) return;
  let parent = 0;
  while (parent * 2 + 1 < limit) {
    let child = parent * 2 + 1;
    if (child + 1 < limit && compare(heap[child + 1], heap[child]) > 0) child++;
    if (compare(heap[child], index) <= 0) break;
    heap[parent] = heap[child];
    parent = child;
  }
  heap[parent] = index;
}

function pageMatches(population: ActivityPopulationRun[], browse: Browse, start: number) {
  const matches: number[] = [];
  const compare = browse.sort && populationOrder(population, browse.sort);
  return {
    add(index: number, ordinal: number) {
      if (compare) retainMatch(matches, index, start + 20, compare);
      else if (Math.floor(ordinal / 20) === browse.page) matches.push(index);
    },
    rows: () => (compare ? matches.sort(compare).slice(start) : matches).map(index => population[index]),
  };
}

function matchesSearch(row: ActivityPopulationRun, terms: string[]) {
  if (terms.length === 0) return true;
  const text = `${row.title} ${row.runId}`.toLocaleLowerCase("en");
  return terms.every(term => text.includes(term));
}

function searchTerms(browse: Browse) {
  const query = browse.query?.trim();
  return query ? query.toLocaleLowerCase("en").split(/\s+/u) : [];
}

function* browseSelection(selection: ActivityPopulationSelection, input: unknown, chunked: boolean): Generator<void, ActivityPopulationBrowseResult, void> {
  const parsed = ActivityPopulationBrowseSchema.safeParse(input);
  if (!parsed.success) throw new ActivityPopulationError("ACTIVITY_POPULATION_BROWSE_INVALID");
  const browse = parsed.data;
  const terms = searchTerms(browse);
  const start = browse.page * 20;
  let totalMatches = 0;
  const check = dashboardReadSlice(chunked);
  const matches = pageMatches(selection.population, browse, start);
  let workflowAvailable = browse.workflow === undefined, total = 0;
  let selectedRun: ActivityPopulationRun | null = null;
  for (let index = 0; index < selection.population.length; index++) {
    const row = selection.population[index];
    yield* check();
    if (browse.workflow !== undefined && row.workflowId !== browse.workflow) continue;
    workflowAvailable = true;
    if (!includedInMetric(row, browse)) continue;
    total++;
    if (!matchesSearch(row, terms)) continue;
    matches.add(index, totalMatches);
    totalMatches++;
    if (row.runId === browse.run) selectedRun = row;
  }
  if (!workflowAvailable) throw new ActivityPopulationError("ACTIVITY_POPULATION_WORKFLOW_UNAVAILABLE");
  if (chunked) yield;
  if (browse.page > Math.max(0, Math.ceil(totalMatches / 20) - 1)) throw new ActivityPopulationError("ACTIVITY_POPULATION_PAGE_UNAVAILABLE");
  if (browse.run !== undefined && selectedRun === null) throw new ActivityPopulationError("ACTIVITY_POPULATION_RUN_UNAVAILABLE");
  const identity = { from: selection.report.from, to: selection.report.to, token: selection.snapshot.token, browse };
  return ActivityPopulationBrowseResultSchema.parse({ identity: { ...identity, digest: sha256Hex(canonicalJsonStringify(identity)) }, total,
    totalMatches, start, rows: matches.rows(), run: selectedRun });
}

type PopulationInput = {
  database: AuthorityDatabase; clock: Pick<Clock, "now" | "nowMs">;
  signingKey?: Uint8Array;
  sourceIdentity?: string;
  descriptors: Parameters<typeof queryActivitySummaries>[2]["descriptors"];
  ledger: Parameters<typeof queryActivitySummaries>[2]["ledger"];
};

type VisitSummary = NonNullable<Parameters<typeof queryActivitySummaries>[3]>;

function populationSource(input: PopulationInput) {
  const { database, clock } = input;
  const signingKey = input.signingKey ?? randomBytes(32);
  const reports = createActivitySelectionService<VisitSummary>({ database, clock, signingKey,
    ...(input.sourceIdentity === undefined ? {} : { sourceIdentity: input.sourceIdentity }),
    read: (from, to, generatedAt, visit) => queryActivitySummaries(database, { from, to, generatedAt }, input, visit),
    chunks: (from, to, generatedAt, visit) => activitySummaryChunks(database, { from, to, generatedAt }, input, { visitTopLevel: visit }),
  });
  const signer = createActivitySnapshotSigner(ActivityPopulationIdentitySchema, "ap1", clock, signingKey);
  const retained = new Map<string, ActivityPopulationSelection>();
  return { database, clock, reports, signer, retained, sourceIdentity: input.sourceIdentity };
}

type Source = ReturnType<typeof populationSource>;
type Position = ReturnType<AuthorityDatabase["dashboard"]["runSummaryReadPosition"]>;
type SelectionToken = { encoded: unknown } | undefined;

function cachedSelection(source: Source, range: string, token: SelectionToken) {
  const { retained, clock, database } = source;
  const cached = retained.get(range);
  const minimumLifeMs = token === undefined ? ACTIVITY_SNAPSHOT_LIFETIME_MS / 2 : 0;
  if (cached !== undefined && Date.parse(cached.snapshot.expiresAt) > clock.nowMs() + minimumLifeMs
    && (token === undefined || token.encoded === cached.snapshot.token)
    && cached.snapshot.sourceIdentity === (source.sourceIdentity ?? database.backup.getSourceDatabaseIdentity())) return cached;
}

function* buildSelection(source: Source, { from, to }: { from: string; to: string },
  selected: ReturnType<Source["signer"]["decode"]> | undefined, chunked: boolean) {
  const { reports, signer } = source;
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
  return selection;
}

function retainSelection({ retained }: Source, range: string, selection: ActivityPopulationSelection) {
  const { population, successfulTiming, report } = selection;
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

function positionChanged(retainedPosition: Position | undefined, position: Position) {
  return retainedPosition?.authorityGeneration !== position?.authorityGeneration
    || retainedPosition?.searchState !== position?.searchState
    || retainedPosition?.schemaCookie !== position?.schemaCookie
    || retainedPosition?.changeLogSeq !== position?.changeLogSeq;
}

function populationReader(source: Source) {
  const { database, signer, retained } = source;
  let retainedPosition: Position | undefined;
  return function* read(rangeInput: unknown, token: SelectionToken, chunked: boolean): Generator<void, ActivityPopulationSelection, void> {
    const selected = token === undefined ? undefined : signer.decode(token.encoded);
    const bounds = ActivityPopulationRangeSchema.safeParse(rangeInput);
    if (!bounds.success) throw new ActivityPopulationError("ACTIVITY_POPULATION_RANGE_INVALID");
    const { from, to } = bounds.data;
    const position = database.dashboard.runSummaryReadPosition();
    if (positionChanged(retainedPosition, position)) {
      retainedPosition = position;
      retained.clear();
    }
    const range = `${from}/${to}`;
    const cached = cachedSelection(source, range, token);
    if (cached !== undefined) return cached;
    const selection = yield* buildSelection(source, bounds.data, selected, chunked);
    if (position !== undefined && selected === undefined) retainSelection(source, range, selection);
    return selection;
  };
}

export function createActivityPopulationService(input: PopulationInput) {
  const source = populationSource(input);
  const { database, reports } = source;
  const read = populationReader(source);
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
export interface ActivityPopulationService {
  read(range: unknown): ActivityPopulationSelection | Promise<string>;
  readSelected(range: unknown, token: unknown, browse?: unknown): ActivityPopulationSelectedRead | Promise<string>;
  exportSelected(range: unknown, token: unknown): Awaitable<Omit<ActivityPopulationExport, "selection">>;
}
