import { defineLaneRead, type DashboardReadLanes, type LaneReadContext, type LaneReadDefinition } from "../../../storage/sqlite/dashboard-read-host.js";
import type { RunQueueProjection } from "../../../runs/projections/run-queue-projection.js";
import { buildSearchMetadataChunks, exportSearchMetadata, SearchMetadataFileSchema } from "../../../runs/exports/search-metadata-export.js";
import { selectionDownload } from "../../../runs/exports/selection-download.js";
import { calendarLaneRead, createCalendarQuery } from "../../../runs/queries/calendar.js";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { DASHBOARD_CATALOG_MODULES, WORKFLOW_MODULES, READABLE_WORKFLOW_MODULES } from "../../registries/workflow-registry.js";
import { SETTINGS_SCHEMA_HASH } from "../../../../models/config/settings.js";
import { CrossDateSearchQuerySchema } from "../../../../models/dashboard/search.js";
import { SearchMetadataExportRequestSchema } from "../../../../models/dashboard/search-export.js";
import { OperatorXlsxExportRequestSchema, OperatorXlsxSearchDocumentSchema } from "../../../../models/dashboard/xlsx-export.js";
import { FingerprintSchema } from "../../../../rules/identity/ids.js";
import { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { laneAuthorityMeta, type BootstrapQueryDeps } from "../../../runs/queries/bootstrap.js";
import { createAuthorityCrossDateSearchService, rethrowSearchLaneError, storedSearchQueuedTitle, withSearchSelectionRefusals } from "../../../runs/queries/search.js";
import { collectSearchDocumentChunks, type collectSearchDocument, type OperatorXlsxExportServiceDependencies } from "../../../runs/exports/operator-xlsx-export-service.js";
import { createDashboardStreamHub, type DashboardStreamHubDeps } from "../../../transports/http/subscriptions/dashboard-stream.js";
import type { ShellRouteDeps } from "../../../transports/http/routes/shell-types.js";
import { composeGeneratedExports } from "./generated-exports.js";
import { serializeDashboardRows } from "../../../storage/sqlite/dashboard-read-slice.js";
import type { AuthorityTableName } from "../../../../models/config/authority.js";

const searchDescriptors = { resolve: (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor };
const registeredWorkflows = READABLE_WORKFLOW_MODULES.map(module => module.descriptor.id);
// All three search reads share the BFF's key, including after a lane restart.
const laneSigningKey = { signingKey: FingerprintSchema };
const [SearchExportSelectionSchema] = OperatorXlsxExportRequestSchema.shape.selection.options;
const searchExportTables = ["runs", "run_search", "run_checkpoints", "run_receipts", "run_results", "run_evidence"] as const satisfies readonly AuthorityTableName[];
type SearchDocumentDependencies = Parameters<typeof collectSearchDocument>[0];

function withLaneSearch<Result>(context: LaneReadContext, signingKey: string, read: (deps: SearchDocumentDependencies) => Result, exportSelection = false): Result {
  const { history, nowMs } = context;
  const sourceIdentity = AuthorityDatabase.sourceDatabaseIdentity({ kind: "profile", binding: context.start.binding });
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

export function composeShellLaneReads(lanes: DashboardReadLanes, cursorSigningKey: Uint8Array) {
  const signingKey = FingerprintSchema.parse(Buffer.from(cursorSigningKey).toString("hex"));
  const read = async <Args>(definition: LaneReadDefinition<Args, unknown>, args: Args, signal?: AbortSignal) => {
    try { return (await lanes.read(definition, args, signal === undefined ? {} : { signal })).body; }
    catch (error) { return rethrowSearchLaneError(error); }
  };
  return {
    searchPage: (query: z.output<typeof CrossDateSearchQuerySchema>, signal?: AbortSignal) => read(searchPageRead, { query, signingKey }, signal),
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

type ShellReadInput = Pick<BootstrapQueryDeps,
  "appVersion" | "actorLabel" | "clock" | "descriptorSetHash" | "preflightReport" | "workbookCompatibility">
  & { readLanes?: DashboardReadLanes; projection: Pick<RunQueueProjection, "runFold" | "generation">; database: AuthorityDatabase };

export function composeShellReads(input: ShellReadInput) {
  const { database, clock } = input;
  const sourceIdentity = database.getSourceDatabaseIdentity();
  const cursorSigningKey = randomBytes(32);
  const lane = input.readLanes === undefined ? undefined : composeShellLaneReads(input.readLanes, cursorSigningKey);
  const search = createAuthorityCrossDateSearchService({ database, sourceIdentity, clock, cursorSigningKey, descriptors: searchDescriptors, registeredWorkflows,
    queuedTitle: runId => storedSearchQueuedTitle(database, runId) });
  const bootstrap: BootstrapQueryDeps = { appVersion: input.appVersion, actorLabel: input.actorLabel, clock,
    modules: DASHBOARD_CATALOG_MODULES, descriptorSetHash: input.descriptorSetHash, settingsSchemaHash: SETTINGS_SCHEMA_HASH,
    preflightReport: input.preflightReport, projection: input.projection,
    authorityMeta: input.readLanes === undefined ? () => database.getMeta() : laneAuthorityMeta(input.readLanes),
    workbookCompatibility: input.workbookCompatibility };
  return { routes: { bootstrap, search, calendar: lane?.calendar ?? createCalendarQuery(database, clock),
    ...(lane === undefined ? {} : { searchPage: lane.searchPage }) }, lane, sourceIdentity };
}

/** Shell bootstrap, search, export and subscription use the same production authority. */
export function composeShell(input: ShellReadInput
  & Pick<OperatorXlsxExportServiceDependencies, "ids" | "artifacts">
  & DashboardStreamHubDeps
  & { activity: import("../../../runs/queries/activity-selection.js").ActivitySelectionService;
    /** The Activity lane's whole XLSX document; without it the selected report is read and collected here. */
    readActivityDocument?: Extract<OperatorXlsxExportServiceDependencies, { readActivityDocument: unknown }>["readActivityDocument"];
    descriptors: Parameters<typeof createAuthorityCrossDateSearchService>[0]["descriptors"] }
): ShellRouteDeps {
  const { clock, ids, artifacts } = input;
  const database = input.database.dashboardHistory();
  input.database.registerRunSearchDeclarations(WORKFLOW_MODULES.map(({ descriptor }) => ({
    workflow: descriptor.id, version: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    subjectProjection: descriptor.subjectProjection ?? null,
  })));
  const { routes, lane, sourceIdentity } = composeShellReads({ ...input, database });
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
