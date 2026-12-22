import { createHmac } from "node:crypto";
import { DAILY_RECORDS_EXPORT_EMPTY, DAILY_RECORDS_MAX_ROWS, DAILY_RECORDS_PAGE_SIZE, DailyRecordsExportRequestSchema, DailyRecordsQuerySchema, DailyRecordsSelectionSchema, DailyRecordsWireSchema,
  type DailyRecord, type DailyRecordsExportRequest, type DailyRecordsExportRow, type DailyRecordsQuery, type DailyRecordsWire } from "../../../models/dashboard/daily-records.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/queue-fields.js";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { WorkflowRecords } from "../../../workflow-kit/records-declaration.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { FingerprintSchema } from "../../../rules/identity/ids.js";
import { storedRunFailure } from "../../storage/sqlite/authority-errors.js";
import { DailyRecordsRunUnreadableError, DashboardSnapshotOvertakenError, SectionUnavailableError } from "../commands/refusals.js";
import { dailyRecordsRangeLimit, readDailyRecordRows } from "./daily-records-population.js";
import { dailyRecordsExportRows } from "../exports/daily-records-table.js";
import { finishActivityRead } from "./activity-summaries.js";

type SelectionSource = Pick<DailyRecordsWire, "today" | "coverage"> & {
  sourceIdentity: string;
  generation: number;
  personKey: string;
  workbooks: WorkflowRecords["workbooks"];
  label: (workflow: string) => string;
};

type RunCount = DailyRecordsWire["workflows"][number]["days"][number] & Pick<DailyRecord, "workflowId">;

function worksheets(counts: readonly RunCount[], { workbooks, label }: Pick<SelectionSource, "workbooks" | "label">) {
  const byWorkflow = new Map<DailyRecord["workflowId"], Omit<RunCount, "workflowId">[]>(workbooks.map(workflowId => [workflowId, []]));
  for (const { workflowId, day, records } of counts) {
    const days = byWorkflow.get(workflowId) ?? [];
    days.push({ day, records });
    byWorkflow.set(workflowId, days);
  }
  return [...byWorkflow].map(([workflowId, days]) => ({ workflowId, label: label(workflowId), days }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.workflowId.localeCompare(b.workflowId));
}

function selectDailyRecordRows(population: readonly DailyRecord[], { workflow, outcome }: DailyRecordsQuery) {
  return population.filter(row => (workflow === undefined || row.workflowId === workflow)
    && (outcome === undefined || row.outcome === outcome))
    .sort((a, b) => b.day.localeCompare(a.day) || Date.parse(b.queuedAt) - Date.parse(a.queuedAt) || a.id.localeCompare(b.id));
}

export function checkedDailyRecordsSelection(source: Pick<SelectionSource, "sourceIdentity" | "generation" | "personKey">, query: DailyRecordsQuery,
  population: readonly DailyRecord[]) {
  const { from, to, workflow, outcome, month } = query;
  const selection = DailyRecordsSelectionSchema.parse({ from, to, ...(workflow === undefined ? {} : { workflow }), ...(outcome === undefined ? {} : { outcome }) });
  const rows = selectDailyRecordRows(population, query);
  const selectionDigest = createHmac("sha256", source.personKey).update(canonicalJsonStringify({
    domain: "daily-records-v1", sourceIdentity: source.sourceIdentity, generation: source.generation, month, selection, rows,
  })).digest("hex");
  if (query.selectionDigest !== undefined && query.selectionDigest !== selectionDigest) throw new DashboardSnapshotOvertakenError();
  return { selection, selectionDigest, rows };
}

export function readDailyRecordsSelection(source: SelectionSource, query: DailyRecordsQuery,
  selected: ReturnType<typeof checkedDailyRecordsSelection>, counts: readonly RunCount[]): DailyRecordsWire {
  const { month, offset = 0 } = query;
  const { selection, selectionDigest, rows } = selected;
  const people = new Set(rows.flatMap(row => row.identityRestricted === true || row.person === null ? [] : [row.person.key]));
  const nextOffset = offset + DAILY_RECORDS_PAGE_SIZE;
  const restricted = rows.filter(row => row.identityRestricted === true).length;
  const olderFormat = rows.filter(row => row.identityRestricted !== true && row.unavailableReason === "older-evidence-format").length;
  const notVerified = rows.filter(row => row.identityRestricted !== true && row.unavailableReason === "identity-not-verified").length;
  const identified = rows.filter(row => row.identityRestricted !== true && row.person !== null).length;
  return DailyRecordsWireSchema.parse({
    schemaVersion: 1, today: source.today, coverage: source.coverage, selection, selectionDigest, month,
    workflows: worksheets(counts, source), offset,
    totals: { records: rows.length, distinctPeople: people.size, identified,
      unidentified: rows.length - identified - restricted - olderFormat - notVerified, restricted, olderFormat, notVerified },
    nextOffset: nextOffset < rows.length ? nextOffset : null,
    rows: rows.slice(offset, nextOffset),
  });
}

type SnapshotDeps = { database: AuthorityDatabase; clock: Pick<Clock, "now">; personKey: string; sourceIdentity: string; records: WorkflowRecords };
type ReaderDeps = SnapshotDeps & { labels: Readonly<Record<string, string>> };

function workflowLabel({ labels, records }: Pick<ReaderDeps, "labels" | "records">, id: string) {
  return Object.hasOwn(labels, id) ? labels[id] : records.resolve(id)?.label ?? UNAVAILABLE_WORKFLOW_LABEL;
}

const dailyRecordsFuture = "Daily records are available through today.";
const dailyRecordsExportLimit = `This export exceeds the daily records limit of ${DAILY_RECORDS_MAX_ROWS.toLocaleString("en-US")} source runs or rows. Select a shorter date range.`;

export const dailyRecordsRefusalMessages: readonly string[] = [
  dailyRecordsFuture, dailyRecordsRangeLimit, dailyRecordsExportLimit, DAILY_RECORDS_EXPORT_EMPTY,
];

function dailyRecordsSnapshot({ database, clock, personKey, sourceIdentity, records }: SnapshotDeps, query: DailyRecordsQuery) {
  const today = searchPartitionDay(clock.now());
  if (query.to > today) throw new SectionUnavailableError(dailyRecordsFuture);
  const keyOf = (eid: string) => FingerprintSchema.parse(createHmac("sha256", personKey).update(sourceIdentity).update("\0").update(eid).digest("hex"));
  return { today, keyOf, records, sourceIdentity, personKey, generation: database.getMeta().authorityGeneration };
}

type SelectedSnapshot = {
  records: WorkflowRecords;
  key: string;
  selected: ReturnType<typeof checkedDailyRecordsSelection>;
  navigation: ReturnType<AuthorityDatabase["dashboard"]["readDailyRecordsNavigation"]>;
};

const selectedSnapshots = new WeakMap<AuthorityDatabase, SelectedSnapshot>();

export function* readDailyRecords(deps: ReaderDeps, query: DailyRecordsQuery, chunked: boolean) {
  const { database } = deps;
  const snapshot = dailyRecordsSnapshot(deps, query);
  const { today, records, sourceIdentity } = snapshot;
  const { month, from, to, workflow, outcome, selectionDigest } = query;
  const key = canonicalJsonStringify([database.changeKey(), sourceIdentity, deps.personKey, today, month, from, to,
    workflow ?? null, outcome ?? null]);
  let saved = selectedSnapshots.get(database);
  if (saved === undefined || saved.records !== records || saved.key !== key || saved.selected.selectionDigest !== selectionDigest) {
    const navigation = database.dashboard.readDailyRecordsNavigation({ month, today, edges: records.edges });
    if (chunked) yield;
    const population = yield* readDailyRecordRows(database, { from, to, workflow }, snapshot, chunked);
    saved = { key, records, navigation, selected: checkedDailyRecordsSelection(snapshot, query, population) };
    selectedSnapshots.set(database, saved);
  }
  return readDailyRecordsSelection({ ...snapshot, coverage: saved.navigation.coverage, workbooks: records.workbooks,
    label: id => workflowLabel(deps, id) }, query, saved.selected, saved.navigation.counts);
}

function exportedRows(deps: ReaderDeps, rows: readonly DailyRecord[]) {
  if (rows.length === 0) throw new SectionUnavailableError(DAILY_RECORDS_EXPORT_EMPTY);
  return dailyRecordsExportRows(rows, id => workflowLabel(deps, id));
}

export function* readDailyRecordsExportRows(deps: ReaderDeps, { selection, scope }: DailyRecordsExportRequest, chunked: boolean) {
  const snapshot = dailyRecordsSnapshot(deps, selection);
  const { from, to, workflow } = selection;
  try {
    const visible = checkedDailyRecordsSelection(snapshot, selection,
      yield* readDailyRecordRows(deps.database, { from, to, workflow }, snapshot, chunked)).rows;
    if (scope !== "workbook") return exportedRows(deps, visible);
    const workbook = yield* readDailyRecordRows(deps.database,
      { from: "0000-01-01", to: snapshot.today, workflow }, snapshot, chunked);
    checkedDailyRecordsSelection(snapshot, selection, workbook.filter(row => row.day >= from && row.day <= to));
    return exportedRows(deps, selectDailyRecordRows(workbook, selection));
  } catch (error) {
    if (error instanceof SectionUnavailableError && error.message === dailyRecordsRangeLimit) {
      throw new SectionUnavailableError(dailyRecordsExportLimit);
    }
    throw error;
  }
}

export interface DailyRecordsReader {
  read(query: DailyRecordsQuery, signal?: AbortSignal): DailyRecordsWire | Promise<string>;
  readExport?(request: DailyRecordsExportRequest, signal?: AbortSignal): DailyRecordsExportRow[] | Promise<DailyRecordsExportRow[]>;
}

function withNamedRunFailures<T>(database: AuthorityDatabase, read: () => T): T {
  try { return database.withAuthorityReadSnapshot(read); }
  catch (error) {
    const detail = storedRunFailure(error, id => database.authority.runs.get(id)?.envelope.workflow);
    if (detail !== undefined) throw new DailyRecordsRunUnreadableError(detail, error);
    throw error;
  }
}

export function createDailyRecordsReader(deps: ReaderDeps): DailyRecordsReader {
  return {
    read(query, signal) {
      signal?.throwIfAborted();
      return withNamedRunFailures(deps.database, () =>
        finishActivityRead(readDailyRecords(deps, DailyRecordsQuerySchema.parse(query), false)));
    },
    readExport(request, signal) {
      signal?.throwIfAborted();
      return withNamedRunFailures(deps.database, () =>
        finishActivityRead(readDailyRecordsExportRows(deps, DailyRecordsExportRequestSchema.parse(request), false)));
    },
  };
}
