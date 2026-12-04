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
  type BulkRunCommandResponse,
  type CapacityRequest,
  type CommandRequest,
  type CommandResult,
  type RunWorkerStartupFailure,
} from "../../../rules/commands/commands.js";
import { parseCommand, safeParseCommand } from "../../../rules/commands/parse-command.js";
import type { CommandKernel } from "./command-kernel.js";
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

export interface DashboardCommandService {
  execute(input: unknown): CommandResult;

  submit(input: unknown): Promise<CommandResult>;

  executeBulk(input: unknown): Promise<BulkRunCommandResponse>;

  completeConsumed(request: CommandRequest, result: CommandResult): Promise<CommandResult>;

  /** Publishes an already-executed command's applied result exactly as `execute` does, without executing it again. */
  publish(input: unknown, result: CommandResult): void;
}

// Derive child command IDs from bulk ID and run ID for exact replay.
export { deriveBulkChildCommandId } from "../../../rules/commands/command-groups.js";


const SPANLESS_RUN_TYPES = new Set([
  "pause", "resume", "rename", "bump", "cancel", "delete",
  "recheck-write", "resolve-write-absent", "fail-read-back",
]);

// Declare which committed commands can create or release runnable work and who wakes its worker.
const CAPACITY_AFTER_COMMIT = {
  "start-run": "submit",
  resume: "submit",
  retry: "submit",
  cancel: "publish",
  "recover-run": "none",
  "resolve-gate": "publish",
  "resolve-workbook-reference-row": "publish",
  "enqueue-intake-manifest": "publish",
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

export function createDashboardCommandService(deps: DashboardCommandServiceDeps): DashboardCommandService {
  function executeOne(input: unknown, parentCommandId?: string): CommandResult {
    const result = deps.kernel.execute(input, parentCommandId);
    publish(input, result);
    return result;
  }
  function publish(input: unknown, result: CommandResult): void {
    if (result.state !== "applied") return;
    const request = parseCommand(input);
    requestCommittedCapacity(deps.startWorkerCapacity, request, result, inWorkflowLane);
    const project = (update: () => void) => publishProjection(update, deps.reportProjectionFailure);
    if (request.family === "application") {
      for (const { runId } of request.payload.targets) project(() => deps.projection.refreshRun(runId));
      return;
    }

    if (request.family === "start" || (request.family === "intake" && request.type === "enqueue-intake-manifest")
      || (request.family === "run" && request.type === "retry")) {
      project(() => deps.projection.ingestAuthority());
      return;
    }

    if (request.family === "gate" || request.family === "run" && request.type === "resolve-workbook-reference-row") {
      project(() => deps.projection.ingestAuthority());
      return;
    }
    if (request.family === "ocr-review") project(() => deps.projection.refreshRun(request.target.runId));

    if (request.family === "run" && SPANLESS_RUN_TYPES.has(request.type)) {
      project(() => deps.projection.refreshRun(request.target.runId));
    }
  }

  // Choose sync or async execution by envelope family; malformed input still reaches kernel validation.
  const WorkerBrowserSniffSchema = z.strictObject({ family: z.literal("worker-browser") }).loose();

  const startTails = new Map<string, Promise<void>>();
  /** One capacity ensure at a time per workflow, so concurrent commands never race a spawn; a `start:` key admits that workflow's Starts one at a time. */
  async function inWorkflowLane<Result>(key: string, work: () => Promise<Result>): Promise<Result> {
    const previous = startTails.get(key);
    let release: () => void = () => undefined;
    const current = new Promise<void>(resolve => { release = resolve; });
    startTails.set(key, current);
    if (previous !== undefined) await previous;
    try { return await work(); }
    finally {
      if (startTails.get(key) === current) startTails.delete(key);
      release();
    }
  }
  async function completeConsumed(request: CommandRequest, result: CommandResult): Promise<CommandResult> {
    if ((result.state !== "applied" && result.state !== "already-applied") || !needsWorkerCapacity(request) || deps.startWorkerCapacity === undefined) return result;
    const capacity = deps.startWorkerCapacity, key = capacity.workflowOf(request);
    return key === undefined ? result : inWorkflowLane(key, () => completeCapacity(capacity, request, result));
  }
  async function submit(input: unknown): Promise<CommandResult> {
    if (AssistantModelPreferenceCommandRequestSchema.safeParse(input).success) return deps.kernel.executeAssistantModelPreference(input);
    if (WorkerBrowserSniffSchema.safeParse(input).success) {
      const result = await deps.kernel.executeWorkerPool(input);
      publish(input, result);
      return result;
    }
    const parsed = safeParseCommand(input);
    if (parsed.success && parsed.data.family === "application") {
      const result = executeOne(input);
      if (result.state === "applied" && parsed.data.type === "pause-all-and-quit") deps.quitAccepted?.();
      return result;
    }
    if (!parsed.success || parsed.data.type === "recover-run") return executeOne(input);
    const request = parsed.data;
    if (request.family === "settings" && request.type === "apply-settings" && request.source === "dashboard"
      && deps.executeOrdinarySettings !== undefined) {
      const result = await deps.executeOrdinarySettings(request);
      publish(request, result);
      return result;
    }
    const capacity = deps.startWorkerCapacity;
    const key = needsWorkerCapacity(request) ? capacity?.workflowOf(request) : undefined;
    if (request.family === "start") {
      const start = async () => { const result = await deps.kernel.executeStart(request); publish(request, result); return result; };
      // Starts of one workflow still admit one at a time, so their preflights never overlap; only capacity leaves the reply.
      const result = key === undefined ? await start() : await inWorkflowLane(`start:${key}`, start);
      if (capacity === undefined || key === undefined || (result.state !== "applied" && result.state !== "already-applied")) return result;
      // Start replies once its run is committed; a startup that fails later shows on the workflow's worker cards.
      capacity.detach(inWorkflowLane(key, () => capacity.ensure(request, result)));
      return result;
    }
    if (capacity === undefined || key === undefined || !needsWorkerCapacity(request)) return executeOne(request);
    return inWorkflowLane(key, async () => completeCapacity(capacity, request, executeOne(request)));
  }

  return Object.freeze({
    execute: executeOne,
    submit,
    completeConsumed,
    publish,

    // Whole-request refusals reach no target; each target outcome remains a separate vector entry.
    async executeBulk(input: unknown): Promise<BulkRunCommandResponse> {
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
        // Repeated run targets would replay one child ID and falsely claim two independent outcomes.
        return BulkRunCommandResponseSchema.parse({
          state: "refused",
          code: "schema-mismatch",
          message: "the bulk request names the same run more than once; a run appears at most once in a batch",
        });
      }

      const results: BulkRunCommandOutcome[] = [];
      const queued = new Map<string, { child: CapacityRequest; result: CommandResult }>(), workflowOfRun = new Map<string, string>();
      for (const target of request.targets) {
        const commandId = deriveBulkChildCommandId(request.bulkCommandId, target.runId);
        const child = deriveBulkChildCommand(request, target);
        let result: CommandResult;
        try {
          result = executeOne(child, request.bulkCommandId);
          const typed = parseCommand(child);
          if (deps.startWorkerCapacity !== undefined && (result.state === "applied" || result.state === "already-applied") && needsWorkerCapacity(typed)) {
            const workflow = deps.startWorkerCapacity.workflowOf(typed);
            if (workflow !== undefined) {
              workflowOfRun.set(target.runId, workflow);
              if (!queued.has(workflow)) queued.set(workflow, { child: typed, result });
            }
          }
        } catch (error) {
          // A thrown child stops the batch with an indeterminate outcome.
          results.push({ outcome: "errored", runId: target.runId, commandId, detail: errorText(error) });
          break;
        }
        const outcomeClass = bulkChildClass(result);
        if (outcomeClass === "errored") {
          results.push({ outcome: "errored", runId: target.runId, commandId,
            detail: result.state === "rejected" ? result.message : "Command has no terminal outcome; retain its original identity." });
          break;
        }
        results.push(
          outcomeClass === "conflict" && result.state === "conflict"
            ? {
              outcome: "conflict",
              runId: target.runId,
              commandId,
              currentVersion: result.currentVersion,
              detail: result.message,
            }
            : outcomeClass === "refused" && result.state === "rejected"
              ? { outcome: "refused", runId: target.runId, commandId, code: result.code, detail: result.message }
              : {
                outcome: "applied",
                runId: target.runId,
                commandId,
                replayed: result.state === "already-applied",
                detail: result.state === "already-applied"
                  ? `${request.type} had already been recorded for this run under the same batch`
                  : `${request.type} recorded`,
              },
        );
      }

      const capacity = deps.startWorkerCapacity;
      if (capacity !== undefined) for (const [workflow, { child, result }] of queued) {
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
    },
  });
}
