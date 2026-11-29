import { randomBytes } from "node:crypto";
import { z } from "zod";
import { ActivityPopulationError, createActivityPopulationService } from "../../../runs/queries/activity-population.js";
import { ActivityRangeSchema, ActivitySnapshotError } from "../../../runs/queries/activity-selection.js";
import { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { defineLaneRead, type DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import { createTransactionHistory } from "../../../storage/sqlite/transaction-history.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { FingerprintSchema } from "../../../../rules/identity/ids.js";
import { ErrorCatalogCodeSchema, type ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import { ActivityPopulationExportSchema, type ActivityPopulationSelection } from "../../../../models/dashboard/activity-population.js";
import type { queryActivitySummaries } from "../../../runs/queries/activity-summaries.js";
import type { ActivityRouteDeps } from "../../../transports/http/routes/activity-types.js";
import { SERVER_REGISTRY } from "../../registries/workflow-registry.js";
import { activityDocumentOf } from "../../../runs/exports/operator-xlsx-export-service.js";
import { OperatorXlsxActivityDocumentSchema, OperatorXlsxActivityExportRequestSelectionSchema } from "../../../../models/dashboard/xlsx-export.js";
import { serializeDashboardRows } from "../../../storage/sqlite/dashboard-read-slice.js";
import { AuthoritySnapshotChangedError } from "../../../storage/sqlite/authority-errors.js";

type ActivitySummaryDeps = Parameters<typeof queryActivitySummaries>[2];
type ActivityInput = ActivitySummaryDeps & { database: AuthorityDatabase; clock: Clock };
type LocalPopulation = ReturnType<typeof createActivityPopulationService>;
/** An Activity XLSX document collected from one proved authority generation. */
type LaneXlsx = { readActivityDocument: (selection: z.input<typeof OperatorXlsxActivityExportRequestSelectionSchema>) => Promise<z.output<typeof OperatorXlsxActivityDocumentSchema>> };
type LocalActivity = { activity: LocalPopulation["reports"]; activityPopulation: LocalPopulation; reports: LocalPopulation["reports"] };

const ActivityLaneRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("report"), from: z.string(), to: z.string() }),
  z.strictObject({ kind: z.literal("population"), range: z.unknown() }),
  z.strictObject({ kind: z.literal("population-selected"), range: z.unknown(), token: z.unknown(), browse: z.unknown().optional() }),
  z.strictObject({ kind: z.literal("population-export"), range: z.unknown(), token: z.unknown() }),
  z.strictObject({ kind: z.literal("xlsx-document"), selection: z.unknown() }),
]);
const codesWith = <Prefix extends string>(prefix: Prefix) => z.enum(ErrorCatalogCodeSchema.options.filter(
  (code): code is Extract<ErrorCatalogCode, `${Prefix}${string}`> => code.startsWith(prefix)));
const ActivityLaneRefusalSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("snapshot-refused"), code: codesWith("ACTIVITY_SNAPSHOT_") }),
  z.strictObject({ state: z.literal("population-refused"), code: codesWith("ACTIVITY_POPULATION_") }),
]);
const servedPrefix = '{"state":"served","body":';
const ActivityCsvFileSchema = ActivityPopulationExportSchema.omit({ selection: true });

function* populationJson({ population, ...selection }: ActivityPopulationSelection) {
  const rows = yield* serializeDashboardRows(population, row => JSON.stringify(row));
  return `${JSON.stringify(selection).slice(0, -1)},"population":[${rows}]}`;
}

const lanePopulations = new WeakMap<AuthorityDatabase, {
  signingKey: string;
  logRevision: number | undefined;
  sourceIdentity: string;
  clock: { nowMs: number };
  service: LocalPopulation;
}>();

/** The lane proves these sources unchanged between slices. Token expiry and admission remain inside the service. */
export const activityLaneRead = defineLaneRead(import.meta.url, "activity", {
  lane: "navigation", priority: "background", sourceProof: "per-read", cache: false, ignoreSettingsCommands: true, jsonBody: true,
  tables: ["runs", "deleted_runs", "run_delegations", "delegation_dependencies", "run_checkpoints", "gate_results", "commands", "command_audits",
    "run_results", "run_receipts", "run_failures", "run_search", "write_intents",
    "assistant_messages", "assistant_conversations", "assistant_actions", "assistant_chats"],
  args: z.strictObject({ signingKey: FingerprintSchema, request: ActivityLaneRequestSchema, readLogTiming: z.boolean().optional() }),
  *chunks({ history, nowMs, start, logs }, { signingKey, request, readLogTiming }): Generator<void, string, void> {
    const timing = readLogTiming ? logs.timeline() : undefined;
    const logRevision = timing?.activityTimingRevision();
    let held = lanePopulations.get(history);
    if (held?.signingKey !== signingKey || held.logRevision !== logRevision) {
      const sourceIdentity = AuthorityDatabase.sourceDatabaseIdentity({ kind: "profile", binding: start.binding });
      const clock = { nowMs };
      const service = createActivityPopulationService({ database: history, ...(timing === undefined ? {} : { timing }),
        clock: { now: () => new Date(clock.nowMs), nowMs: () => clock.nowMs }, sourceIdentity,
        signingKey: Buffer.from(signingKey, "hex"), ledger: createTransactionHistory(history.authority),
        descriptors: { resolve: workflowId => SERVER_REGISTRY[workflowId]?.descriptor } });
      held = { signingKey, logRevision, sourceIdentity, clock, service };
      lanePopulations.set(history, held);
    }
    held.clock.nowMs = nowMs;
    const { service, sourceIdentity } = held;
    const collect = function* (): Generator<void, string, void> {
      try {
        let body: string;
        switch (request.kind) {
          case "xlsx-document": {
            const selection = OperatorXlsxActivityExportRequestSelectionSchema.parse(request.selection);
            const report = yield* service.reports.readSelectedChunks(selection.from, selection.to, selection.snapshotToken);
            yield;
            body = JSON.stringify(activityDocumentOf(sourceIdentity, report, selection));
            break;
          }
          case "report": {
            const report = yield* service.reports.readChunks(request.from, request.to);
            yield;
            body = JSON.stringify(report);
            break;
          }
          case "population": {
            body = yield* populationJson(yield* service.readChunks(request.range));
            break;
          }
          case "population-selected": {
            const selected = yield* service.readSelectedChunks(request.range, request.token, request.browse);
            const selection = yield* populationJson(selected.selection);
            body = `{"selection":${selection},"browse":${JSON.stringify(selected.browse)}}`;
            break;
          }
          case "population-export": {
            const { selection: _selection, ...file } = yield* service.exportSelectedChunks(request.range, request.token);
            yield;
            body = JSON.stringify(file);
            break;
          }
        }
        return `${servedPrefix}${body}}`;
      } catch (error) {
        if (error instanceof ActivitySnapshotError) return JSON.stringify({ state: "snapshot-refused", code: error.code });
        if (error instanceof ActivityPopulationError) return JSON.stringify({ state: "population-refused", code: error.code });
        throw error;
      }
    };
    if (timing === undefined) return yield* collect();
    const iterator = collect();
    for (;;) {
      const result = timing.withReadSnapshot(() => {
        if (timing.activityTimingRevision() !== logRevision) throw new AuthoritySnapshotChangedError();
        return iterator.next();
      });
      if (result.done) return result.value;
      yield;
    }
  },
});

function laneActivity(lanes: Pick<DashboardReadLanes, "read">, key: Uint8Array, readLogTiming: boolean): ActivityRouteDeps & LaneXlsx {
  const signingKey = FingerprintSchema.parse(Buffer.from(key).toString("hex"));
  const read = async (request: z.input<typeof ActivityLaneRequestSchema>): Promise<string> => {
    const { body } = await lanes.read(activityLaneRead, { signingKey, request, readLogTiming });
    if (body.startsWith(servedPrefix) && body.endsWith("}")) return body.slice(servedPrefix.length, -1);
    const reply = ActivityLaneRefusalSchema.parse(JSON.parse(body));
    if (reply.state === "snapshot-refused") throw new ActivitySnapshotError(reply.code);
    throw new ActivityPopulationError(reply.code);
  };
  return {
    activity: {
      read: (from, to) => { ActivityRangeSchema.parse({ from, to }); return read({ kind: "report", from, to }); },
    },
    activityPopulation: {
      read: range => read({ kind: "population", range }),
      readSelected: (range, token, browse) => read({ kind: "population-selected", range, token, ...(browse === undefined ? {} : { browse }) }),
      exportSelected: async (range, token) => ActivityCsvFileSchema.parse(JSON.parse(await read({ kind: "population-export", range, token }))),
    },
    readActivityDocument: async selection => OperatorXlsxActivityDocumentSchema.parse(JSON.parse(await read({ kind: "xlsx-document", selection }))),
  };
}

/** `reports` is the request-thread report the queue projection's summaries read; the routes use `activity`, on a lane when one is given. */
export function composeActivity(input: ActivityInput): LocalActivity;
export function composeActivity(input: ActivityInput & { readLanes: Pick<DashboardReadLanes, "read">; readLogTiming?: boolean }): ActivityRouteDeps & Pick<LocalActivity, "reports"> & LaneXlsx;
export function composeActivity(input: ActivityInput & { readLanes?: Pick<DashboardReadLanes, "read">; readLogTiming?: boolean }): ActivityRouteDeps & Pick<LocalActivity, "reports"> & Partial<LaneXlsx>;
export function composeActivity(input: ActivityInput & { readLanes?: Pick<DashboardReadLanes, "read">; readLogTiming?: boolean }): ActivityRouteDeps & Pick<LocalActivity, "reports"> & Partial<LaneXlsx> {
  // One key for this runtime: the lane issues and validates the same tokens as the request-thread service.
  const signingKey = randomBytes(32);
  const activityPopulation = createActivityPopulationService({ ...input, signingKey });
  const { reports } = activityPopulation;
  if (input.readLanes !== undefined) return { ...laneActivity(input.readLanes, signingKey, input.readLogTiming ?? false), reports };
  return { activity: reports, activityPopulation, reports };
}
