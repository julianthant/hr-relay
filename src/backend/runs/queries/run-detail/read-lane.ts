import { z } from "zod";
import { ErrorCatalogCodeSchema, type ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import {
  WorkerBrowserObservationSchema, WorkerSetupRefusalCodeSchema, WorkerHeldReasonSchema,
  WorkerMemberStateSchema, WorkerExitSettlementSchema, WorkerDirectiveSchema,
} from "../../../../models/run/worker-control.js";
import { WorkerPoolMemberSchema } from "../../../../models/run/worker-slot.js";
import { BrowserSystemIdSchema, IsoInstantSchema, RunIdSchema } from "../../../../rules/identity/ids.js";
import { WorkerActivitySchema, WorkerStopReasonSchema } from "../../../runtime/workers/worker-messages.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import { readStoredRunWorkflow } from "../stored-run-read.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { LogWriter } from "../../../storage/events/log-writer.js";
import { defineLaneRead, type DashboardReadLanes, type LaneReadContext, type LaneReadDefinition } from "../../../storage/sqlite/dashboard-read-host.js";
import { serveRunProjection, type ServedRunProjection } from "../../projections/served-run-projection.js";
import { RunDetailWireSchema, RunCaptureAvailabilityWireSchema, RunDetailSectionResponseSchema, RunLogSearchQuerySchema,
  RunLogSearchResponseSchema, NotePageSchema, type RunDetailWire, type RunDetailSectionResponse } from "../../../../models/dashboard/run-detail.js";
import { RUN_PANEL_BATCH_LIMIT } from "../../../../models/dashboard/run-panel-batch.js";
import { ProjectionDegradedError, LogIdentityRefusedError, LogDisplayRefusedError, DiagnosticBundleCorruptError,
  DiagnosticBundleBytesMissingError, TargetNotFoundError, SectionUnavailableError } from "../../commands/refusals.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import type { buildRunDetail } from "../run-detail.js";
import { requireTrustRun } from "../../trust/run-reader.js";
import { buildRunLogsWhole, createRunNoteScanCache, searchRunStepNotes, type RunNoteScanCache } from "../run-logs.js";
import { buildRunSection } from "../run-sections.js";
import { ItemAttemptHistoryRequestSchema, type ItemAttemptHistoryRequest, type ItemAttemptHistoryResponse } from "../../../../models/dashboard/item-attempt-history.js";
import { OcrReviewRefusedError } from "../../../processing/ocr/review-authority.js";
import { ProtectedSubjectDisplayRefusedError } from "../../start/protected-input.js";
import { WorkbookLibraryError } from "../../../workbooks/workbook-library-error.js";
import { RunDetailSectionSchema } from "../../../../models/dashboard/primitives.js";
import type { Clock } from "../../../../rules/time/clock.js";

export const PANEL_SECTIONS = ["captures", "identity-gate", "parked-write", "failure", "workbook-writes"] as const;

const workerExitBase = {
  code: z.int().nullable(), signal: z.string().nullable(), at: IsoInstantSchema, settlement: WorkerExitSettlementSchema,
};
const WorkerExitSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ ...workerExitBase, outcome: z.literal("stopped"), reason: WorkerStopReasonSchema.optional() }),
  z.strictObject({ ...workerExitBase, outcome: z.literal("crashed"), failureCode: ErrorCatalogCodeSchema.optional() }),
  z.strictObject({ ...workerExitBase, outcome: z.literal("setup-refused"), failureCode: WorkerSetupRefusalCodeSchema }),
]);
const WorkerMemberSchema = z.strictObject({
  member: WorkerPoolMemberSchema, lifetimeId: z.string().min(1), version: z.int().nonnegative(),
  state: WorkerMemberStateSchema, directive: WorkerDirectiveSchema,
  pid: z.int().positive().optional(), startedAt: IsoInstantSchema, activity: WorkerActivitySchema.optional(),
  browsers: z.array(WorkerBrowserObservationSchema), browserSystems: z.array(BrowserSystemIdSchema).optional(),
  exit: WorkerExitSchema.optional(), held: WorkerHeldReasonSchema.optional(),
}).transform((view): WorkerMemberView => ({
  ...view, pid: view.pid, activity: view.activity, exit: view.exit, held: view.held,
}));
const ProcessFactsSchema = z.strictObject({ operatorName: z.string(), workers: z.array(WorkerMemberSchema) });
type ProcessFacts = z.output<typeof ProcessFactsSchema>;

const RunPanelTargetSchema = z.strictObject({ runId: RunIdSchema, captures: RunCaptureAvailabilityWireSchema });
const RunReadRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("detail"), runId: RunIdSchema, captures: RunCaptureAvailabilityWireSchema }),
  z.strictObject({ kind: z.literal("section"), runId: RunIdSchema, section: RunDetailSectionSchema, cursor: z.string().optional() }),
  RunPanelTargetSchema.extend({ kind: z.literal("panel") }),
  z.strictObject({ kind: z.literal("panels"), targets: z.array(RunPanelTargetSchema).min(1).max(RUN_PANEL_BATCH_LIMIT) }),
  z.strictObject({ kind: z.literal("log-search"), runId: RunIdSchema, query: RunLogSearchQuerySchema }),
  z.strictObject({ kind: z.literal("attempt-history"), runId: RunIdSchema, request: ItemAttemptHistoryRequestSchema }),
]);
const messageRefusals = [TargetNotFoundError, SectionUnavailableError, LogIdentityRefusedError,
  ProjectionDegradedError, DiagnosticBundleBytesMissingError, DiagnosticBundleCorruptError] as const;
const catalogRefusals = [LogDisplayRefusedError, OcrReviewRefusedError, ProtectedSubjectDisplayRefusedError] as const;
const WorkbookErrorCodeSchema = z.enum(ErrorCatalogCodeSchema.options.filter(
  (code): code is Extract<ErrorCatalogCode, `WORKBOOK_${string}`> => code.startsWith("WORKBOOK_"),
));
const LaneReplySchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("served"), body: z.string() }),
  z.strictObject({ state: z.literal("receipt-missing") }),
  z.strictObject({ state: z.literal("workbook-refused"), code: WorkbookErrorCodeSchema }),
  z.strictObject({ state: z.literal("refused"), name: z.string(), message: z.string() }),
  z.strictObject({ state: z.literal("invalid"), issues: z.array(z.strictObject({
    path: z.array(z.union([z.string(), z.number()])), message: z.string(),
  })) }),
]);
type LaneReply = z.infer<typeof LaneReplySchema>;

export class MissingLaneReceipt extends Error {}

type ServedLanePanel = { detail: ServedRunProjection<RunDetailWire>; logs: ServedRunProjection<z.output<typeof NotePageSchema>>;
  logsPosition: number; sections: readonly ServedRunProjection<RunDetailSectionResponse>[] };
type ServedLaneProjection = ServedRunProjection<RunDetailWire | RunDetailSectionResponse | z.output<typeof RunLogSearchResponseSchema> | ItemAttemptHistoryResponse>
  | ServedLanePanel | readonly ServedLanePanel[];

function laneReply(build: () => ServedLaneProjection): LaneReply {
  try {
    return { state: "served", body: JSON.stringify(build()) };
  } catch (error: unknown) {
    if (error instanceof MissingLaneReceipt) return { state: "receipt-missing" };
    if (error instanceof WorkbookLibraryError) return { state: "workbook-refused", code: error.code };
    if (error instanceof z.ZodError) return { state: "invalid", issues: error.issues.map(({ path, message }) =>
      ({ path: path.map(key => typeof key === "symbol" ? String(key) : key), message })) };
    if (error instanceof Error && [...messageRefusals, ...catalogRefusals].some(Refusal => error instanceof Refusal)) {
      return { state: "refused", name: error.name, message: error.message };
    }
    throw error;
  }
}

function throwLaneRefusal(name: string, message: string): never {
  const CatalogRefusal = catalogRefusals.find(candidate => candidate.name === name);
  if (CatalogRefusal !== undefined) throw new CatalogRefusal();
  const Refusal = messageRefusals.find(candidate => candidate.name === name);
  if (Refusal === undefined) throw new Error(`run-read-lane-unknown-refusal: ${name}`);
  throw new Refusal(message);
}

interface RunDetailLaneResources {
  readonly deps: RunDetailQueryDeps;
  update(facts: ProcessFacts, logsPosition: number): void;
  forRun(runId: string): RunDetailQueryDeps;
}

type LaneComposeContext = Pick<LaneReadContext, "native" | "history" | "start" | "logs">;
type ComposedLaneResources = RunDetailLaneResources & { noteScanCache: RunNoteScanCache; facts: ProcessFacts };

function composedResources(laneResources: WeakMap<AuthorityDatabase, ComposedLaneResources>, context: LaneComposeContext,
  compose: (context: LaneComposeContext, facts: ProcessFacts) => RunDetailLaneResources): ComposedLaneResources {
  const held = laneResources.get(context.history);
  if (held !== undefined) return held;
  const facts: ProcessFacts = { operatorName: "", workers: [] };
  const resources = { ...compose(context, facts), noteScanCache: createRunNoteScanCache(), facts };
  laneResources.set(context.history, resources);
  return resources;
}

export function defineRunDetailLaneRead(module: string, projectDetail: typeof buildRunDetail, compose: (context: LaneComposeContext, facts: ProcessFacts) => RunDetailLaneResources) {
  const laneResources = new WeakMap<AuthorityDatabase, ComposedLaneResources>();
  return defineLaneRead(module, "run-detail", {
    lane: "navigation", priority: "interactive", processFacts: true, args: RunReadRequestSchema,
    prebuild(context) {
      const timeline = context.logs.timeline();
      timeline.withReadSnapshot(() => composedResources(laneResources, context, compose));
    },
    run(context, request) {
      const timeline = context.logs.timeline();
      return timeline.withReadSnapshot(() => laneReply(() => {
        const facts = ProcessFactsSchema.parse(context.processFacts);
        const resources = composedResources(laneResources, context, compose);
        Object.assign(resources.facts, facts);
        const { deps, noteScanCache } = resources;
        if (request.kind === "log-search") {
          const run = requireTrustRun(deps.runReader, request.runId);
          return serveRunProjection(RunLogSearchResponseSchema, searchRunStepNotes(run, readStoredRunWorkflow(deps, run), request.query, timeline), run);
        }
        if (request.kind === "attempt-history") return attemptHistoryOf(deps).read(request.runId, request.request);
        const logsPosition = timeline.highWaterMark();
        resources.update(facts, logsPosition);
        if (request.kind === "section") {
          return buildRunSection(resources.forRun(request.runId), request.runId, request.section, { cursorInput: request.cursor, noteScanCache });
        }
        if (request.kind === "detail") return projectDetail(resources.forRun(request.runId), request.runId, request.captures);
        const panel = ({ runId, captures }: z.output<typeof RunPanelTargetSchema>): ServedLanePanel => {
          const scoped = resources.forRun(runId);
          const detail = projectDetail(scoped, runId, captures);
          const logs = readWholePanelLogs(scoped, runId, detail);
          const sections = PANEL_SECTIONS.filter(name => name !== "captures" && detail.availableSections.includes(name))
            .map(name => buildRunSection(scoped, runId, name));
          return { detail, logs, logsPosition, sections };
        };
        return request.kind === "panel" ? panel(request) : request.targets.map(panel);
      }));
    },
  });
}

type RunLaneDefinition = LaneReadDefinition<z.output<typeof RunReadRequestSchema>, LaneReply>;
const runReadBindings = new WeakMap<RunDetailQueryDeps, {
  lanes: DashboardReadLanes; definition: RunLaneDefinition; revision: number; facts?: string; waitForRunLogs?: LogWriter["waitForRunLogs"];
}>();

export function bindRunDetailReadLane(deps: RunDetailQueryDeps, lanes: DashboardReadLanes, definition: RunLaneDefinition, waitForRunLogs?: LogWriter["waitForRunLogs"]): void {
  runReadBindings.set(deps, { lanes, definition, revision: 0, waitForRunLogs });
}

export function hasRunDetailReadLane(deps: RunDetailQueryDeps): boolean {
  return runReadBindings.has(deps);
}

const RUN_READ_PHASES = ["prepare", "log-batch", "lane", "finish"] as const;
type RunReadPhase = typeof RUN_READ_PHASES[number];
interface RunReadPhaseTrace { readonly clock: Pick<Clock, "monotonicMs">; phase: RunReadPhase; since: number; readonly spent: Record<RunReadPhase, number> }
const phaseTraces = new WeakMap<AbortSignal, RunReadPhaseTrace>();

export function traceRunReadPhases(signal: AbortSignal, clock: Pick<Clock, "monotonicMs">): () => string {
  const trace: RunReadPhaseTrace = { clock, phase: "prepare", since: clock.monotonicMs(), spent: { prepare: 0, "log-batch": 0, lane: 0, finish: 0 } };
  phaseTraces.set(signal, trace);
  return () => {
    const elapsed = clock.monotonicMs() - trace.since;
    const spans = RUN_READ_PHASES.map(phase => `${phase}=${String(Math.round(trace.spent[phase] + (phase === trace.phase ? elapsed : 0)))}ms`);
    return `in ${trace.phase}: ${spans.join(" ")}`;
  };
}

function markRunReadPhase(signal: AbortSignal | undefined, phase: RunReadPhase): void {
  const trace = signal === undefined ? undefined : phaseTraces.get(signal);
  if (trace === undefined) return;
  const now = trace.clock.monotonicMs();
  trace.spent[trace.phase] += now - trace.since;
  trace.phase = phase;
  trace.since = now;
}

const readOptions = (slot: string, signal?: AbortSignal, tab?: string) => ({
  ...(signal === undefined ? {} : { signal }),
  ...(tab === undefined ? {} : { slot: { subscriberId: tab, slot } }),
});

function runReadTarget(request: z.output<typeof RunReadRequestSchema>) {
  if (request.kind === "panels") {
    const runIds = request.targets.map(target => target.runId);
    return { runIds, slot: `run-panels:${runIds.toSorted().join(",")}` };
  }
  const name = request.kind === "section" ? `run-section:${request.section}` : `run-${request.kind}`;
  return { runIds: [request.runId], slot: `${name}:${request.runId}` };
}

export async function requestRunRead(
  deps: RunDetailQueryDeps, request: z.input<typeof RunReadRequestSchema>, signal?: AbortSignal, tab?: string,
): Promise<string | undefined> {
  const binding = runReadBindings.get(deps);
  if (binding === undefined) return undefined;
  signal?.throwIfAborted();
  const parsed = RunReadRequestSchema.parse(request);
  const { runIds, slot } = runReadTarget(parsed);
  markRunReadPhase(signal, "log-batch");
  await binding.waitForRunLogs?.(runIds, signal);
  signal?.throwIfAborted();
  const withWorkers = parsed.kind === "panel" || parsed.kind === "panels" || (parsed.kind === "section" && parsed.section === "parked-write");
  if (deps.operatorName === undefined) throw new Error("run-read-lane-operator-name-missing");
  const facts = { operatorName: deps.operatorName(), workers: withWorkers ? deps.workerMembers?.() ?? [] : [] };
  const key = JSON.stringify(facts);
  if (key !== binding.facts) {
    binding.facts = key;
    binding.revision++;
  }
  markRunReadPhase(signal, "lane");
  const response = await binding.lanes.read(binding.definition, parsed, {
    ...readOptions(slot, signal, tab), processFacts: { revision: binding.revision, facts },
  });
  markRunReadPhase(signal, "finish");
  return replyBody(parsed, response.body);
}

function replyBody(parsed: z.output<typeof RunReadRequestSchema>, body: string) {
  const reply = LaneReplySchema.parse(JSON.parse(body));
  switch (reply.state) {
    case "served": return reply.body;
    case "receipt-missing": {
      if (parsed.kind !== "section" || parsed.section !== "receipt") throw new Error("run-read-lane-unexpected-receipt-refusal");
      return undefined;
    }
    case "workbook-refused": throw new WorkbookLibraryError(reply.code);
    case "refused": return throwLaneRefusal(reply.name, reply.message);
    case "invalid": throw new z.ZodError(reply.issues.map(issue => ({ ...issue, code: "custom" })));
  }
}

export function readRunAttemptHistoryBody(deps: RunDetailQueryDeps, runId: string, request: ItemAttemptHistoryRequest,
  { signal, tab }: { signal?: AbortSignal; tab?: string } = {}): string | Promise<string> {
  if (hasRunDetailReadLane(deps)) {
    return requestRunRead(deps, { kind: "attempt-history", runId: RunIdSchema.parse(runId), request }, signal, tab)
      .then(body => body ?? JSON.stringify(attemptHistoryOf(deps).read(runId, request)));
  }
  return JSON.stringify(attemptHistoryOf(deps).read(runId, request));
}

function attemptHistoryOf(deps: RunDetailQueryDeps) {
  if (deps.itemAttemptHistory === undefined) throw new SectionUnavailableError("same-item attempt history is not composed");
  return deps.itemAttemptHistory;
}

export function readWholePanelLogs(deps: RunDetailQueryDeps, runId: string, detail: RunDetailWire) {
  if (!detail.availableSections.includes("logs")) throw new SectionUnavailableError(`section logs is not available for run ${runId}`);
  return buildRunLogsWhole(deps, runId, deps.projection.runFold(runId), requireTrustRun(deps.runReader, runId)).payload;
}

export const LanePanelSchema = z.strictObject({
  detail: RunDetailWireSchema, logs: NotePageSchema, logsPosition: z.number().int().nonnegative(), sections: z.array(RunDetailSectionResponseSchema),
});
export const LanePanelsSchema = z.array(LanePanelSchema).min(1).max(RUN_PANEL_BATCH_LIMIT);
