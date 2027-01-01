import { createSerialization, type Serialize } from "./command-serialization.js";
import { deriveBulkChildCommand, deriveBulkChildCommandId } from "../../../rules/commands/command-groups.js";
import { allBulkChildrenRefusedAsSamples, bulkChildClass } from "../../../rules/commands/command-lifecycle.js";

import { z } from "zod";
import {
  AssistantModelPreferenceCommandRequestSchema,
  BulkRunCommandRequestSchema,
  BulkRunCommandResponseSchema,
  CommandResultSchema,
  needsWorkerCapacity,
  type BulkRunCommandOutcome,
  type BulkRunCommandRequest,
  type BulkRunCommandResponse,
  type CapacityRequest,
  type CommandRequest,
  type CommandResult,
  type RunWorkerStartupFailure,
} from "../../../rules/commands/commands.js";
import { parseCommand, safeParseCommand } from "../../../rules/commands/parse-command.js";
import type { CommandKernel } from "./command-kernel.js";
import type { RunBasicCommand } from "./run-lifecycle-commands.js";
import type { RunQueueProjection } from "../projections/run-queue-projection.js";
import { errorText } from "../lifecycle/support.js";
import { RunWorkerStartupError, type RunWorkerCapacity } from "./run-worker-capacity.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { NotificationInbox } from "../notifications/inbox.js";

export interface DashboardCommandServiceDeps {
  readonly kernel: CommandKernel;
  readonly executeOrdinarySettings?: (command: Extract<CommandRequest, { family: "settings"; type: "apply-settings" }>) => Promise<CommandResult>;
  readonly projection: Pick<RunQueueProjection, "ingestAuthority" | "refreshRun">;
  readonly reportProjectionFailure?: (error: unknown) => void;
  readonly startWorkerCapacity?: RunWorkerCapacity;
  readonly quitAccepted?: () => void;
  readonly commandNotices?: Pick<NotificationInbox, "record">;
}

type StartRequest = Extract<CommandRequest, { family: "start" }>;

export interface DashboardCommandService {
  execute(input: unknown): CommandResult;

  submit(input: unknown): Promise<CommandResult>;

  executeBulk(input: unknown): Promise<BulkRunCommandResponse>;

  completeConsumed(request: CommandRequest, result: CommandResult): Promise<CommandResult>;

  publish(input: unknown, result: CommandResult): void;

  readonly heldStart: (commandId: string) => StartRequest | undefined;
}

export { deriveBulkChildCommandId } from "../../../rules/commands/command-groups.js";

const SPANLESS_RUN_TYPES = new Set([
  "delete", "recheck-write", "resolve-write-absent", "fail-read-back",
]);

const CAPACITY_AFTER_COMMIT = {
  "start-run": "submit",
  resume: "submit",
  retry: "submit",
  cancel: "publish",
  "recover-run": "none",
  "resolve-gate": "publish",
  "resolve-workbook-reference-row": "publish",
  "enqueue-intake-manifest": "none",
  "recheck-write": "publish",
  "resolve-write-absent": "publish",
  "fail-read-back": "publish",
  "resume-worker": "worker",
  "stop-worker": "publish",
  "correct-ocr-record": "none",
  "discard-ocr-record": "none",
  "restore-ocr-record": "none",
  "add-ocr-record": "none",
  "pause-all": "none",
  "pause-all-and-quit": "none",
  "check-parked-write": "none",
  "set-assistant-model-preference": "none",
  "annotate-failure": "none",
  "set-batch-grouping": "none",
  "inspect-intake": "none",
  "confirm-intake-mapping": "none",
  "correct-intake-row": "none",
  "exclude-intake-row": "none",
  "validate-intake": "none",
  "plan-worker-count": "none",
  "spawn-worker": "none",
  "remove-worker": "none",
  "retry-worker": "none",
  "pause-worker": "none",
  "refresh-browser": "none",
  "reopen-browser": "none",
  "apply-settings": "none",
  "apply-protected-settings": "none",
  pause: "none",
  bump: "none",
  rename: "none",
  delete: "none",
  "resolve-workbook-row": "none",
  "notification-read": "none",
  "notification-unread": "none",
  "notification-snooze": "none",
  "notification-unsnooze": "none",
  "notification-read-all": "none",
  "notification-unread-all": "none",
  "notification-snooze-all": "none",
  "notification-unsnooze-all": "none",
  "notification-clear": "none",
  "notification-read-listed": "none",
} as const satisfies Record<CommandRequest["type"], "submit" | "publish" | "worker" | "none">;

function publishProjection(update: () => void, reportFailure: DashboardCommandServiceDeps["reportProjectionFailure"]): void {
  try { update(); }
  catch (error) {
    if (reportFailure === undefined) throw error;
    reportFailure(error);
  }
}

function requestCommittedCapacity(
  capacity: RunWorkerCapacity | undefined, request: CommandRequest, result: CommandResult,
  inWorkflowLane: (workflow: string, work: () => Promise<void>) => Promise<void>,
): void {
  if (capacity === undefined || CAPACITY_AFTER_COMMIT[request.type] !== "publish") return;
  const includeCancellation = request.type === "cancel" || request.type === "stop-worker";
  capacity.detach(Promise.resolve().then(async () => {
    await Promise.all(capacity.queuedWorkflows(result, includeCancellation).map((workflow, index) =>
      inWorkflowLane(workflow, () => capacity.ensureContinuation(workflow, request, index + 1))));
  }));
}

async function ensureCapacity(capacity: RunWorkerCapacity, request: CapacityRequest, result: CommandResult): Promise<RunWorkerStartupFailure | undefined> {
  try { await capacity.ensure(request, result); return undefined; }
  catch (error) {
    if (result.state !== "applied" && result.state !== "already-applied") throw error;
    return error instanceof RunWorkerStartupError ? error.failure : {
      state: "unknown", code: "RUN_QUEUED_WORKER_UNAVAILABLE",
      message: ERROR_CATALOG.RUN_QUEUED_WORKER_UNAVAILABLE.text, detail: errorText(error),
    };
  }
}
async function completeCapacity(capacity: RunWorkerCapacity, request: CapacityRequest, result: CommandResult): Promise<CommandResult> {
  if (result.state !== "applied" && result.state !== "already-applied") return result;
  const workerStartup = await ensureCapacity(capacity, request, result);
  return workerStartup === undefined ? result : CommandResultSchema.parse({ ...result, workerStartup });
}

type CommandContext = { deps: DashboardCommandServiceDeps; inWorkflowLane: Serialize; heldStarts: Set<StartRequest> };

function executeOne(context: CommandContext, input: unknown, parentCommandId?: string): CommandResult {
  const result = context.deps.kernel.execute(input, parentCommandId);
  publish(context, input, result);
  return result;
}

function needsAuthorityRefresh(request: CommandRequest) {
  return request.family === "start" || request.family === "gate"
    || (request.family === "run" && ["retry", "cancel", "pause", "resume", "rename", "bump", "resolve-workbook-reference-row"].includes(request.type));
}

function publish({ deps, inWorkflowLane }: CommandContext, input: unknown, result: CommandResult): void {
  if (result.state !== "applied") return;
  const request = parseCommand(input);
  requestCommittedCapacity(deps.startWorkerCapacity, request, result, inWorkflowLane);
  const project = (update: () => void) => publishProjection(update, deps.reportProjectionFailure);
  if (request.family === "application") {
    for (const { runId } of request.payload.targets) project(() => deps.projection.refreshRun(runId));
    return;
  }

  if (needsAuthorityRefresh(request)) {
    project(() => deps.projection.ingestAuthority());
    return;
  }
  if (request.family === "ocr-review") project(() => deps.projection.refreshRun(request.target.runId));

  if (request.family === "run" && SPANLESS_RUN_TYPES.has(request.type)) {
    project(() => deps.projection.refreshRun(request.target.runId));
  }
}

const WorkerBrowserSniffSchema = z.strictObject({ family: z.literal("worker-browser") }).loose();

async function completeConsumed({ deps, inWorkflowLane }: CommandContext, request: CommandRequest, result: CommandResult): Promise<CommandResult> {
  if ((result.state !== "applied" && result.state !== "already-applied") || !needsWorkerCapacity(request) || deps.startWorkerCapacity === undefined) return result;
  const capacity = deps.startWorkerCapacity, key = capacity.workflowOf(request);
  return key === undefined ? result : inWorkflowLane(key, () => completeCapacity(capacity, request, result));
}

async function submit(context: CommandContext, input: unknown): Promise<CommandResult> {
  const { deps } = context;
  if (AssistantModelPreferenceCommandRequestSchema.safeParse(input).success) return deps.kernel.executeAssistantModelPreference(input);
  if (WorkerBrowserSniffSchema.safeParse(input).success) {
    const result = await deps.kernel.executeWorkerPool(input);
    publish(context, input, result);
    return result;
  }
  const parsed = safeParseCommand(input);
  if (parsed.success && parsed.data.family === "application") {
    const result = executeOne(context, input);
    if (result.state === "applied" && parsed.data.type === "pause-all-and-quit") deps.quitAccepted?.();
    return result;
  }
  if (!parsed.success || parsed.data.type === "recover-run") return executeOne(context, input);
  const request = parsed.data;
  if (request.family === "settings" && request.type === "apply-settings" && request.source === "dashboard"
    && deps.executeOrdinarySettings !== undefined) {
    const result = await deps.executeOrdinarySettings(request);
    publish(context, request, result);
    return result;
  }
  return submitRequest(context, request);
}

function submitRequest(context: CommandContext, request: CommandRequest): CommandResult | Promise<CommandResult> {
  const { deps, inWorkflowLane } = context;
  const capacity = deps.startWorkerCapacity;
  const key = needsWorkerCapacity(request) ? capacity?.workflowOf(request) : undefined;
  if (request.family === "start") {
    return holdStart(context, request, () => submitStart(context, request, capacity, key));
  }
  if (request.family === "run" && request.type === "retry") {
    const retry = () => submitRetry(context, request);
    if (capacity === undefined || key === undefined) return retry();
    return inWorkflowLane(key, async () => completeCapacity(capacity, request, await retry()));
  }
  if (capacity === undefined || key === undefined || !needsWorkerCapacity(request)) return executeOne(context, request);
  return inWorkflowLane(key, async () => completeCapacity(capacity, request, executeOne(context, request)));
}

async function holdStart<Result>({ heldStarts }: CommandContext, request: StartRequest, work: () => Promise<Result>): Promise<Result> {
  heldStarts.add(request);
  try {
    return await work();
  } finally {
    heldStarts.delete(request);
  }
}

async function executeStart(context: CommandContext, request: StartRequest): Promise<CommandResult> {
  const result = await context.deps.kernel.executeStart(request);
  publish(context, request, result);
  return result;
}

async function submitStart(context: CommandContext, request: StartRequest,
  capacity: RunWorkerCapacity | undefined, key: string | undefined) {
  const { inWorkflowLane } = context;
  const start = () => executeStart(context, request);
  const result = key === undefined ? await start() : await inWorkflowLane(`start:${key}`, start);
  if (capacity === undefined || key === undefined || (result.state !== "applied" && result.state !== "already-applied")) return result;
  capacity.detach(inWorkflowLane(key, () => capacity.ensure(request, result)));
  return result;
}

async function submitRetry(context: CommandContext, request: RunBasicCommand, parentCommandId?: string) {
  const result = await context.deps.kernel.executeRetry(request, parentCommandId);
  publish(context, request, result);
  return result;
}

async function executeChildren(context: CommandContext, request: BulkRunCommandRequest) {
  const { deps } = context;
  const results: BulkRunCommandOutcome[] = [];
  const queued = new Map<string, { child: CapacityRequest; result: CommandResult }>(), workflowOfRun = new Map<string, string>();
  for (const target of request.targets) {
    const commandId = deriveBulkChildCommandId(request.bulkCommandId, target.runId);
    const child = deriveBulkChildCommand(request, target);
    let result: CommandResult;
    try {
      result = child.family === "run" && child.type === "retry"
        ? await submitRetry(context, child, request.bulkCommandId)
        : executeOne(context, child, request.bulkCommandId);
      const typed = parseCommand(child);
      const capacity = deps.startWorkerCapacity;
      if (capacity !== undefined && (result.state === "applied" || result.state === "already-applied") && needsWorkerCapacity(typed)) {
        queueCapacity(capacity, typed, result, { workflowOfRun, queued, runId: target.runId });
      }
    } catch (error) {
      results.push({ outcome: "errored", runId: target.runId, commandId, detail: errorText(error) });
      break;
    }
    const outcome = childOutcome(request, target.runId, commandId, result);
    results.push(outcome);
    if (outcome.outcome === "errored") break;
  }
  return { results, queued, workflowOfRun };
}

type BulkChildren = Awaited<ReturnType<typeof executeChildren>>;

function queueCapacity(capacity: RunWorkerCapacity, typed: CapacityRequest, result: CommandResult,
  { workflowOfRun, queued, runId }: Pick<BulkChildren, "workflowOfRun" | "queued"> & { runId: string }) {
  const workflow = capacity.workflowOf(typed);
  if (workflow !== undefined) {
    workflowOfRun.set(runId, workflow);
    if (!queued.has(workflow)) queued.set(workflow, { child: typed, result });
  }
}

function childOutcome(request: BulkRunCommandRequest, runId: BulkRunCommandOutcome["runId"], commandId: BulkRunCommandOutcome["commandId"], result: CommandResult): BulkRunCommandOutcome {
  const outcomeClass = bulkChildClass(result);
  if (outcomeClass === "errored") {
    return { outcome: "errored", runId, commandId,
      detail: result.state === "rejected" ? result.message : "Command has no terminal outcome; retain its original identity." };
  }
  if (outcomeClass === "conflict" && result.state === "conflict") {
    return { outcome: "conflict", runId, commandId, currentVersion: result.currentVersion, detail: result.message };
  }
  if (outcomeClass === "refused" && result.state === "rejected") {
    return { outcome: "refused", runId, commandId, code: result.code, detail: result.message };
  }
  return {
    outcome: "applied", runId, commandId, replayed: result.state === "already-applied",
    detail: result.state === "already-applied"
      ? `${request.type} had already been recorded for this run under the same batch`
      : `${request.type} recorded`,
  };
}

async function completeBulk({ deps, inWorkflowLane }: CommandContext, request: BulkRunCommandRequest, children: BulkChildren) {
  const { results, queued, workflowOfRun } = children;
  const capacity = deps.startWorkerCapacity;
  for (const [workflow, { child, result }] of queued) {
    if (capacity === undefined) break;
    const workerStartup = await inWorkflowLane(workflow, () => ensureCapacity(capacity, child, result));
    if (workerStartup === undefined) continue;
    for (const [index, outcome] of results.entries()) {
      if (outcome.outcome === "applied" && workflowOfRun.get(outcome.runId) === workflow) results[index] = { ...outcome, workerStartup };
    }
  }
  if ((results.length < request.targets.length || results.some(result => result.outcome !== "applied"))
    && !allBulkChildrenRefusedAsSamples(results, request.targets.length)) {
    const count = (outcome: string) => results.filter(result => result.outcome === outcome).length;
    const parts = [[count("applied"), "applied"], [count("conflict"), count("conflict") === 1 ? "conflict" : "conflicts"], [count("refused"), "refused"], [count("errored"), "failed"],
      [request.targets.length - results.length, "not attempted"]].filter(([n]) => n !== 0).map(([n, label]) => `${n} ${label}`);
    deps.commandNotices?.record({ kind: "bulk-incomplete", bulkCommandId: request.bulkCommandId, summary: parts.join(" · ") });
  }
  return BulkRunCommandResponseSchema.parse({
    state: "vector",
    bulkCommandId: request.bulkCommandId,
    type: request.type,
    requestedCount: request.targets.length,
    results,
  });
}

async function executeBulk(context: CommandContext, input: unknown): Promise<BulkRunCommandResponse> {
  const parsed = BulkRunCommandRequestSchema.safeParse(input);
  if (!parsed.success) {

    return BulkRunCommandResponseSchema.parse({
      state: "refused",
      code: "schema-mismatch",
      message: `the bulk request does not parse: ${z.prettifyError(parsed.error)}`,
    });
  }
  const request = parsed.data;

  const runIds = request.targets.map(({ runId }) => runId);
  if (new Set(runIds).size !== runIds.length) {
    return BulkRunCommandResponseSchema.parse({
      state: "refused",
      code: "schema-mismatch",
      message: "the bulk request names the same run more than once; a run appears at most once in a batch",
    });
  }

  return completeBulk(context, request, await executeChildren(context, request));
}

export function createDashboardCommandService(deps: DashboardCommandServiceDeps): DashboardCommandService {
  const context: CommandContext = { deps, inWorkflowLane: createSerialization(), heldStarts: new Set() };
  return Object.freeze<DashboardCommandService>({
    execute: (input: unknown, parentCommandId?: string) => executeOne(context, input, parentCommandId),
    submit: input => submit(context, input),
    completeConsumed: (request, result) => completeConsumed(context, request, result),
    publish: (input, result) => publish(context, input, result),
    executeBulk: input => executeBulk(context, input),
    heldStart: commandId => [...context.heldStarts].find(request => request.commandId === commandId),
  });
}
