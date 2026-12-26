import { DailyRecordsRunUnreadableError, DashboardSnapshotOvertakenError, SectionUnavailableError } from "../../../runs/commands/refusals.js";
import { defineLaneRead, ReadLaneReadError, type DashboardReadLanes, type LaneReadContext, type LaneReadDefinition } from "../../../storage/sqlite/dashboard-read-host.js";
import { buildSearchMetadataChunks, exportSearchMetadata, SearchMetadataFileSchema } from "../../../runs/exports/search-metadata-export.js";
import { selectionDownload } from "../../../runs/exports/selection-download.js";
import { dailyRecordsRefusalMessages, readDailyRecords, readDailyRecordsExportRows } from "../../../runs/queries/daily-records.js";
import { DailyRecordsExportRequestSchema, DailyRecordsExportRowsSchema, DailyRecordsQuerySchema, refusedRecordsDay,
  type DailyRecordsExportRequest } from "../../../../models/dashboard/daily-records.js";
import { calendarLaneRead } from "../../../runs/queries/calendar.js";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { WORKFLOW_MODULES } from "../../registries/workflow-registry.js";
import { WORKFLOW_RECORDS } from "../../registries/workflow-descriptors.js";
import { CrossDateSearchQuerySchema } from "../../../../models/dashboard/search.js";
import { SearchMetadataExportRequestSchema } from "../../../../models/dashboard/search-export.js";
import { OperatorXlsxExportRequestSchema, OperatorXlsxSearchDocumentSchema } from "../../../../models/dashboard/xlsx-export.js";
import { FingerprintSchema } from "../../../../rules/identity/ids.js";
import { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { createAuthorityCrossDateSearchService, rethrowSearchLaneError, storedSearchQueuedTitle, withSearchSelectionRefusals } from "../../../runs/queries/search.js";
import { collectSearchDocumentChunks, type collectSearchDocument, type OperatorXlsxExportServiceDependencies } from "../../../runs/exports/operator-xlsx-export-service.js";
import { createDashboardStreamHub, type DashboardStreamHubDeps } from "../../../transports/http/subscriptions/dashboard-stream.js";
import type { ShellRouteDeps } from "../../../transports/http/routes/shell-types.js";
import { composeGeneratedExports } from "./generated-exports.js";
import { composeShellReads, dailyRecordsLabels, registeredWorkflows, searchDescriptors, type ShellReadInput } from "./shell-reads.js";
import { serializeDashboardRows } from "../../../storage/sqlite/dashboard-read-slice.js";
import type { AuthorityTableName } from "../../../../models/config/authority.js";

const laneSigningKey = { signingKey: FingerprintSchema };
const [SearchExportSelectionSchema] = OperatorXlsxExportRequestSchema.shape.selection.options;
const searchExportTables = ["runs", "run_search", "run_checkpoints", "run_receipts", "run_results", "run_evidence"] as const satisfies readonly AuthorityTableName[];
type SearchDocumentDependencies = Parameters<typeof collectSearchDocument>[0];

function withLaneSearch<Result>(context: LaneReadContext, signingKey: string, read: (deps: SearchDocumentDependencies) => Result, exportSelection = false): Result {
  const { history, nowMs } = context;
  const sourceIdentity = AuthorityDatabase.stopped.sourceDatabaseIdentity({ kind: "profile", binding: context.start.binding });
  const search = createAuthorityCrossDateSearchService({ database: history, sourceIdentity, clock: { now: () => new Date(nowMs) },
    cursorSigningKey: Buffer.from(signingKey, "hex"), descriptors: searchDescriptors, registeredWorkflows,
    queuedTitle: runId => storedSearchQueuedTitle(history, runId), ...(exportSelection ? { exportPageSize: 8 } : {}) });
  return withSearchSelectionRefusals(() => read({ search, sourceIdentity,
    withSearchSnapshot: work => history.withAuthorityReadSnapshot(work) }));
}

const searchPageRead = defineLaneRead(import.meta.url, "search-page", {
  lane: "search", priority: "interactive", sourceProof: "per-read", args: z.strictObject({ ...laneSigningKey, query: CrossDateSearchQuerySchema }),
  run: (context, { signingKey, query }) => withLaneSearch(context, signingKey, ({ search }) => search.search(query)),
});

function* searchDocumentChunks(context: LaneReadContext, signingKey: string, selection: z.output<typeof SearchExportSelectionSchema>) {
  const document = withLaneSearch(context, signingKey, deps => collectSearchDocumentChunks(deps, selection), true);
  for (;;) {
    const step = withSearchSelectionRefusals(() => document.next());
    if (step.done) return step.value;
    yield;
  }
}

export const searchMetadataRead = defineLaneRead(import.meta.url, "search-metadata-export", {
  lane: "search", priority: "background", sourceProof: "per-read", tables: searchExportTables, cache: false,
  args: z.strictObject({ ...laneSigningKey,
    selection: SearchExportSelectionSchema, format: SearchMetadataExportRequestSchema.shape.format }),
  *chunks(context, { signingKey, selection, format }) {
    const document = yield* searchDocumentChunks(context, signingKey, selection);
    yield;
    return yield* buildSearchMetadataChunks(document, format);
  },
});

export const searchDocumentRead = defineLaneRead(import.meta.url, "search-xlsx-selection", {
  lane: "search", priority: "background", sourceProof: "per-read", tables: searchExportTables, cache: false, jsonBody: true,
  args: z.strictObject({ ...laneSigningKey, selection: SearchExportSelectionSchema }),
  *chunks(context, { signingKey, selection }) {
    const document = yield* searchDocumentChunks(context, signingKey, selection);
    yield;
    const results = yield* serializeDashboardRows(document.results, row => JSON.stringify(row));
    return `{"selection":${JSON.stringify(document.selection)},"results":[${results}]}`;
  },
});

const dailyRecordsLaneRead = defineLaneRead(import.meta.url, "daily-records", {
  lane: "search", priority: "background", sourceProof: "per-read", cache: false, nameRunFailures: true,
  args: z.strictObject({ query: DailyRecordsQuerySchema, personKey: FingerprintSchema, labels: z.record(z.string(), z.string()) }),
  *chunks({ history, nowMs, start }, { query, personKey, labels }) {
    const sourceIdentity = AuthorityDatabase.stopped.sourceDatabaseIdentity({ kind: "profile", binding: start.binding });
    return yield* readDailyRecords({ sourceIdentity, database: history, clock: { now: () => new Date(nowMs) },
      personKey, labels, records: WORKFLOW_RECORDS }, query, true);
  },
});

const dailyRecordsExportLaneRead = defineLaneRead(import.meta.url, "daily-records-export", {
  lane: "search", priority: "background", sourceProof: "per-read", cache: false, nameRunFailures: true,
  args: z.strictObject({ request: DailyRecordsExportRequestSchema, personKey: FingerprintSchema, labels: z.record(z.string(), z.string()) }),
  *chunks({ history, nowMs, start }, { request, personKey, labels }) {
    const sourceIdentity = AuthorityDatabase.stopped.sourceDatabaseIdentity({ kind: "profile", binding: start.binding });
    return yield* readDailyRecordsExportRows({ sourceIdentity, database: history, clock: { now: () => new Date(nowMs) },
      personKey, labels, records: WORKFLOW_RECORDS }, request, true);
  },
});

function rethrowDailyRecordsLaneError(error: unknown): never {
  if (error instanceof ReadLaneReadError && error.code === "DASHBOARD_SNAPSHOT_OVERTAKEN") throw new DashboardSnapshotOvertakenError();
  if (error instanceof ReadLaneReadError && error.code === "DAILY_RECORDS_RUN_UNREADABLE") {
    throw new DailyRecordsRunUnreadableError({ message: error.message }, error);
  }
  if (error instanceof ReadLaneReadError && (dailyRecordsRefusalMessages.includes(error.message) || refusedRecordsDay(error.message))) {
    throw new SectionUnavailableError(error.message);
  }
  throw error;
}

export function composeShellLaneReads(lanes: DashboardReadLanes, cursorSigningKey: Uint8Array) {
  const signingKey = FingerprintSchema.parse(Buffer.from(cursorSigningKey).toString("hex"));
  const read = async <Args>(definition: LaneReadDefinition<Args, unknown>, args: Args, signal?: AbortSignal) => {
    try { return (await lanes.read(definition, args, signal === undefined ? {} : { signal })).body; }
    catch (error) { return rethrowSearchLaneError(error); }
  };
  return {
    searchPage: (query: z.output<typeof CrossDateSearchQuerySchema>, signal?: AbortSignal) => read(searchPageRead, { query, signingKey }, signal),
    dailyRecords: {
      read: (query: z.output<typeof dailyRecordsLaneRead.args>["query"], signal?: AbortSignal) =>
        read(dailyRecordsLaneRead, { query, personKey: signingKey, labels: dailyRecordsLabels }, signal).catch(rethrowDailyRecordsLaneError),
      async readExport(request: DailyRecordsExportRequest, signal?: AbortSignal) {
        const body = await read(dailyRecordsExportLaneRead, { request, personKey: signingKey, labels: dailyRecordsLabels }, signal).catch(rethrowDailyRecordsLaneError);
        return DailyRecordsExportRowsSchema.parse(JSON.parse(body));
      },
    },
    calendar: { read: (query: z.output<typeof calendarLaneRead.args>, signal?: AbortSignal) => read(calendarLaneRead, query, signal) },
    searchMetadataExports: { async export(input: unknown, signal?: AbortSignal) {
      const { selection, format } = SearchMetadataExportRequestSchema.parse(input);
      if (selection.kind !== "search") throw new Error("search-export-selection-required");
      const body = await read(searchMetadataRead, { selection, format, signingKey }, signal);
      const file = SearchMetadataFileSchema.parse(JSON.parse(body));
      return selectionDownload(file.body, file.filename, file.mediaType, selection.snapshot.token);
    } },
    readSearchDocument: async (selection: z.output<typeof SearchExportSelectionSchema>) => {
      const body = await read(searchDocumentRead, { selection, signingKey });
      return OperatorXlsxSearchDocumentSchema.parse(JSON.parse(body));
    },
  };
}

export function composeShell(input: Omit<ShellReadInput, "sourceIdentity">
  & Pick<OperatorXlsxExportServiceDependencies, "ids" | "artifacts">
  & DashboardStreamHubDeps
  & { activity: import("../../../runs/queries/activity-selection.js").ActivitySelectionService;
    readActivityDocument?: Extract<OperatorXlsxExportServiceDependencies, { readActivityDocument: unknown }>["readActivityDocument"];
    descriptors: Parameters<typeof createAuthorityCrossDateSearchService>[0]["descriptors"] }
): ShellRouteDeps {
  const { clock, ids, artifacts } = input;
  const database = input.database.history.dashboardHistory();
  input.database.dashboard.registerRunSearchDeclarations(WORKFLOW_MODULES.map(({ descriptor }) => ({
    workflow: descriptor.id, version: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    subjectProjection: descriptor.subjectProjection ?? null,
  })));
  const cursorSigningKey = randomBytes(32);
  const lane = input.readLanes === undefined ? undefined : composeShellLaneReads(input.readLanes, cursorSigningKey);
  const { routes, sourceIdentity } = composeShellReads({ ...input, database, sourceIdentity: database.backup.getSourceDatabaseIdentity() }, cursorSigningKey, lane);
  const localSearch = { search: routes.search, sourceIdentity, withSearchSnapshot: <Result>(read: () => Result) => database.withAuthorityReadSnapshot(read) };
  return {
    ...routes,
    searchMetadataExports: lane?.searchMetadataExports ?? { export: request => exportSearchMetadata(localSearch, request) },
    xlsxExports: composeGeneratedExports({ clock, ids, sourceIdentity, artifacts, authority: input.database.authority.operatorXlsxExports,
      ...(lane === undefined ? localSearch : { readSearchDocument: lane.readSearchDocument }),
      ...(input.readActivityDocument === undefined ? { activityReport: (from: string, to: string, token: string) => input.activity.readSelected(from, to, token) }
        : { readActivityDocument: input.readActivityDocument }) }),
    hub: createDashboardStreamHub(input),
  };
}
