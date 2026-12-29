import { createHmac } from "node:crypto";
import { DAILY_RECORD_RESULT_LABELS, DAILY_RECORDS_EXPORT_EMPTY, DAILY_RECORDS_FUTURE, DAILY_RECORDS_MAX_ROWS, DAILY_RECORDS_PAGE_SIZE,
  DailyRecordsExportRequestSchema, DailyRecordsQuerySchema, DailyRecordsSelectionSchema, DailyRecordsWireSchema,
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
import { searchDailyRecords } from "./daily-records-search.js";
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

function personLabel({ identityRestricted, unavailableReason, person }: DailyRecord): string {
  if (identityRestricted) return "Identity restricted";
  if (unavailableReason === "older-evidence-format") return "Not identified, older evidence";
  if (unavailableReason === "identity-not-verified") return "Identity not verified";
  return person === null ? "Unidentified" : person.label ?? "Identified, name unavailable";
}

function selectDailyRecordRows(population: readonly DailyRecord[], query: DailyRecordsQuery, label: SelectionSource["label"]) {
  const { workflow, workflowIds, outcome, outcomes, sort = "time-desc" } = query;
  const rows = population.filter(row => (workflow === undefined || row.workflowId === workflow)
    && (workflowIds === undefined || workflowIds.includes(row.workflowId))
    && (outcome === undefined || row.outcome === outcome)
    && (outcomes === undefined || outcomes.includes(row.outcome)));
  const value = (row: DailyRecord) => {
    if (sort.startsWith("person-")) return personLabel(row);
    if (sort.startsWith("workflow-")) return label(row.workflowId);
    return DAILY_RECORD_RESULT_LABELS[row.outcome];
  };
  const direction = sort.endsWith("-asc") ? 1 : -1;
  return rows.sort((a, b) => {
    const time = Date.parse(a.queuedAt) - Date.parse(b.queuedAt);
    const primary = sort.startsWith("time-") ? time : value(a).localeCompare(value(b));
    return direction * primary || -time || a.id.localeCompare(b.id);
  });
}

function checkedRows(source: Pick<SelectionSource, "sourceIdentity" | "generation" | "personKey" | "label">, query: DailyRecordsQuery,
  population: readonly DailyRecord[]) {
  const { month, search, offset: _offset, selectionDigest: _digest, ...filters } = query;
  const selection = DailyRecordsSelectionSchema.parse(filters);
  const rows = selectDailyRecordRows(population, query, source.label);
  const selectionDigest = createHmac("sha256", source.personKey).update(canonicalJsonStringify({
    domain: "daily-records-v1", sourceIdentity: source.sourceIdentity, generation: source.generation, month, selection, ...(search === undefined ? {} : { search }), rows,
  })).digest("hex");
  if (query.selectionDigest !== undefined && query.selectionDigest !== selectionDigest) throw new DashboardSnapshotOvertakenError();
  return { selection, selectionDigest, rows };
}

export function checkedDailyRecordsSelection(...args: Parameters<typeof checkedRows>) {
  const checked = checkedRows(...args);
  const people = new Set<string>();
  let restricted = 0, olderFormat = 0, notVerified = 0, identified = 0;
  for (const row of checked.rows) {
    if (row.identityRestricted === true) {
      restricted++;
      continue;
    }
    if (row.unavailableReason === "older-evidence-format") olderFormat++;
    if (row.unavailableReason === "identity-not-verified") notVerified++;
    if (row.person !== null) {
      identified++;
      people.add(row.person.key);
    }
  }
  const records = checked.rows.length;
  return { ...checked, totals: { records, distinctPeople: people.size, identified,
    unidentified: records - identified - restricted - olderFormat - notVerified, restricted, olderFormat, notVerified } };
}

export function readDailyRecordsSelection(source: SelectionSource, query: DailyRecordsQuery,
  selected: ReturnType<typeof checkedDailyRecordsSelection>, counts: readonly RunCount[]): DailyRecordsWire {
  const { month, offset = 0 } = query;
  const { selection, selectionDigest, rows, totals } = selected;
  const nextOffset = offset + DAILY_RECORDS_PAGE_SIZE;
  return DailyRecordsWireSchema.parse({
    schemaVersion: 1, today: source.today, coverage: source.coverage, selection, selectionDigest, month,
    workflows: worksheets(counts, source), offset,
    totals,
    nextOffset: nextOffset < rows.length ? nextOffset : null,
    rows: rows.slice(offset, nextOffset),
  });
}

type SnapshotDeps = { database: AuthorityDatabase; clock: Pick<Clock, "now">; personKey: string; sourceIdentity: string; records: WorkflowRecords };
type ReaderDeps = SnapshotDeps & { labels: Readonly<Record<string, string>> };

function workflowLabel({ labels, records }: Pick<ReaderDeps, "labels" | "records">, id: string) {
  return Object.hasOwn(labels, id) ? labels[id] : records.resolve(id)?.label ?? UNAVAILABLE_WORKFLOW_LABEL;
}

const dailyRecordsExportLimit = `This export exceeds the daily records limit of ${DAILY_RECORDS_MAX_ROWS.toLocaleString("en-US")} source runs or rows. Select a shorter date range.`;

export const dailyRecordsRefusalMessages: readonly string[] = [
  dailyRecordsRangeLimit, dailyRecordsExportLimit, DAILY_RECORDS_EXPORT_EMPTY,
];

function dailyRecordsSnapshot({ database, clock, personKey, sourceIdentity, records, labels }: ReaderDeps, query: DailyRecordsQuery) {
  const today = searchPartitionDay(clock.now());
  if (query.to > today) throw new SectionUnavailableError(DAILY_RECORDS_FUTURE + today);
  const keyOf = (eid: string) => FingerprintSchema.parse(createHmac("sha256", personKey).update(sourceIdentity).update("\0").update(eid).digest("hex"));
  return { today, keyOf, records, sourceIdentity, personKey, generation: database.getMeta().authorityGeneration,
    label: (id: string) => workflowLabel({ records, labels }, id) };
}

type SelectedSnapshot = {
  records: WorkflowRecords;
  key: string;
  filter: string;
  population: readonly DailyRecord[];
  selected: ReturnType<typeof checkedDailyRecordsSelection>;
  navigation: ReturnType<AuthorityDatabase["dashboard"]["readDailyRecordsNavigation"]>;
};

const selectedSnapshots = new WeakMap<AuthorityDatabase, SelectedSnapshot>();

export function* readDailyRecords(deps: ReaderDeps, query: DailyRecordsQuery, chunked: boolean) {
  const { database } = deps;
  const snapshot = dailyRecordsSnapshot(deps, query);
  const { today, records, sourceIdentity, keyOf } = snapshot;
  const { month, from, to, workflow, workflowIds, outcome, outcomes, sort, search, selectionDigest } = query;
  const key = canonicalJsonStringify([database.changeKey(), sourceIdentity, deps.personKey, today, month, from, to,
    workflow ?? null]);
  const filter = canonicalJsonStringify([workflowIds ?? null, outcome ?? null, outcomes ?? null, sort ?? null, search ?? null, deps.labels]);
  let saved = selectedSnapshots.get(database);
  if (saved === undefined || saved.records !== records || saved.key !== key
    || search === undefined && saved.selected.selectionDigest !== selectionDigest) {
    const navigation = database.dashboard.readDailyRecordsNavigation({ month, today, edges: records.edges });
    if (chunked) yield;
    const population = yield* readDailyRecordRows(database, { from, to, workflow }, snapshot, chunked);
    const selected = checkedDailyRecordsSelection(snapshot, query, searchDailyRecords(population, search, keyOf));
    saved = { key, filter, records, navigation, population, selected };
    selectedSnapshots.set(database, saved);
  } else if (saved.filter !== filter || saved.selected.selectionDigest !== selectionDigest) {
    const selected = checkedDailyRecordsSelection(snapshot, query, searchDailyRecords(saved.population, search, keyOf));
    saved = { ...saved, filter, selected };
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
  const { from, to, workflow, search } = selection;
  try {
    const population = yield* readDailyRecordRows(deps.database, { from, to, workflow }, snapshot, chunked);
    const visible = checkedRows(snapshot, selection, searchDailyRecords(population, search, snapshot.keyOf)).rows;
    if (scope !== "workbook") return exportedRows(deps, visible);
    const workbook = searchDailyRecords(yield* readDailyRecordRows(deps.database,
      { from: "0000-01-01", to: snapshot.today, workflow }, snapshot, chunked), search, snapshot.keyOf);
    checkedRows(snapshot, selection, workbook.filter(row => row.day >= from && row.day <= to));
    return exportedRows(deps, selectDailyRecordRows(workbook, selection, snapshot.label));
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
