import { ActorIdSchema, NotificationIdSchema } from "../../../rules/identity/ids.js";
import { deriveBulkChildCommandId } from "../../../rules/commands/command-groups.js";
import { bulkChildClass, type CommandRowState } from "../../../rules/commands/command-lifecycle.js";
import type { BulkRunCommandAcceptanceRecord, BulkRunCommandOutcome, CommandRequest, CommandResult } from "../../../rules/commands/commands.js";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import type { RunExistence } from "../../../models/config/authority.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import type { NotificationRecord } from "../../../models/notifications/notifications.js";
import { NotificationTargetSchema, type NotificationTarget } from "../../../models/notifications/notification-target.js";
import { publicWriteCommand } from "../commands/write-command-target.js";
import { isRetiredStoredCommand, readStoredBulkChildOutcome } from "./stored-run-read.js";

type CommandNotice = Readonly<{
  request: CommandRequest;
  state: CommandRowState;
  result?: CommandResult;
}>;

const refused = (reason: Extract<NotificationTarget, { kind: "refused" }>["reason"]): NotificationTarget => ({ kind: "refused", reason });

export function createNotificationTargetQuery(deps: {
  get(id: string): NotificationRecord | undefined;
  read(id: string): RunExistence;
  failure(id: string): FailureRecord | undefined;
  host?(run: RunRecord): RunRecord | undefined;
  command(id: string): CommandNotice | undefined;
  bulk(id: string): { acceptance: BulkRunCommandAcceptanceRecord; children: readonly CommandNotice[] } | undefined;
  descriptors: { resolve(workflowId: string): unknown };
  workerWorkflow?(workerId: string): string | undefined;
}) {
  return (id: string, actor: string): NotificationTarget => {
    const notificationId = NotificationIdSchema.parse(id), actorId = ActorIdSchema.parse(actor);
    const dayOf = (runId: string): string | undefined => {
      const current = deps.read(runId);
      if (current.state !== "present") return undefined;
      return searchPartitionDay(new Date((deps.host?.(current.run) ?? current.run).envelope.enqueuedAt));
    };

    const retired = (command: CommandNotice): boolean => isRetiredStoredCommand({
      resolve: workflowId => deps.descriptors.resolve(workflowId),
      runWorkflow: runId => { const current = deps.read(runId); return current.state === "present" ? current.run.envelope.workflow : undefined; },
      workerWorkflow: workerId => deps.workerWorkflow?.(workerId),
    }, command.request, command.result);
    try {
      const row = deps.get(notificationId);
      if (row === undefined) return refused("notification-unavailable");
      if (row.actorId !== actorId) return refused("wrong-actor");
      if (row.trigger === "backfill-gap") return refused("pinned");
      const link = row.links[0];
      if (link === undefined) return refused("target-unavailable");
      if (link.kind === "storage") return { kind: "storage" };
      if (link.kind === "recovery" || link.kind === "command-result") return commandTarget(link, deps.command(link.commandId), dayOf, retired);
      if (link.kind === "bulk-result") return bulkTarget(link.bulkCommandId, deps.bulk(link.bulkCommandId), { dayOf, retired });
      return runTarget(deps, link);
    } catch {
      return refused("target-unavailable");
    }
  };
}

function runTarget(deps: Parameters<typeof createNotificationTargetQuery>[0],
  link: Extract<NotificationRecord["links"][number], { runId: string }>): NotificationTarget {
    const current = deps.read(link.runId);
    if (current.state !== "present") return refused("run-unavailable");
    const host = deps.host?.(current.run);
    if (host !== undefined) return NotificationTargetSchema.parse({ kind: "run", runId: host.envelope.runId, day: searchPartitionDay(new Date(host.envelope.enqueuedAt)), linkedRunId: link.runId });
    const day = searchPartitionDay(new Date(current.run.envelope.enqueuedAt));
    if (link.kind === "failure") {
      const failure = deps.failure(link.failureId);
      if (failure === undefined || failure.runId !== link.runId || current.run.lifecycle.state !== "terminal" || current.run.lifecycle.failureId !== link.failureId) return refused("failure-unavailable");
      return NotificationTargetSchema.parse({ kind: "failure", runId: link.runId, failureId: link.failureId, day });
    }
    return NotificationTargetSchema.parse({ kind: "run", runId: link.runId, day });
  } catch {
}

function commandTarget(link: { kind: "recovery" | "command-result"; commandId: string }, command: CommandNotice | undefined, dayOf: (runId: string) => string | undefined,
  retired: (command: CommandNotice) => boolean): NotificationTarget {
  if (command === undefined || command.request.commandId !== link.commandId) return refused("target-unavailable");
  if (retired(command)) return refused("target-unavailable");
  if (command.result === undefined) {
    if (link.kind === "recovery" && command.state === "admitted") return NotificationTargetSchema.parse({ kind: "recovery", commandId: link.commandId, request: publicWriteCommand(command.request) });
    return refused("target-unavailable");
  }
  const runId = command.request.family === "run" && "runId" in command.request.target ? command.request.target.runId : undefined;
  const day = runId === undefined ? undefined : dayOf(runId);
  if (runId !== undefined && day === undefined) return refused("target-unavailable");
  return NotificationTargetSchema.parse({ kind: "command-result", commandId: link.commandId, ...(day === undefined ? {} : { day }), request: publicWriteCommand(command.request), result: command.result });
}

function bulkTarget(bulkCommandId: string, bulk: { acceptance: BulkRunCommandAcceptanceRecord; children: readonly CommandNotice[] } | undefined,
  { dayOf, retired }: { dayOf: (runId: string) => string | undefined; retired: (command: CommandNotice) => boolean }): NotificationTarget {
  if (bulk === undefined || bulk.acceptance.bulkCommandId !== bulkCommandId) return refused("target-unavailable");
  const { acceptance } = bulk;
  const targets = acceptance.request.targets;
  if (new Set(targets.map(target => target.runId)).size !== targets.length) return refused("target-unavailable");
  const byRun = indexChildren(bulkCommandId, bulk.children);
  if (byRun === undefined) return refused("target-unavailable");
  const results: BulkRunCommandOutcome[] = [];
  const notAttempted: string[] = [];
  for (const target of targets) {
    const child = byRun.get(target.runId);
    if (child === undefined) { notAttempted.push(target.runId); continue; }
    byRun.delete(target.runId);
    if (child.result === undefined) return refused("target-unavailable");
    const outcome = bulkChildOutcome(acceptance.request.type, child.request, child.result);
    if (outcome === undefined) return refused("target-unavailable");
    results.push(readStoredBulkChildOutcome(outcome, retired(child)));
  }
  if (byRun.size !== 0) return refused("target-unavailable");
  const days: Record<string, string> = {};
  for (const target of targets) { const day = dayOf(target.runId); if (day !== undefined) days[target.runId] = day; }
  return NotificationTargetSchema.parse({
    kind: "bulk-result", bulkCommandId, type: acceptance.request.type, requestedCount: targets.length, results, notAttempted, days,
  });
}

function bulkChildOutcome(type: BulkRunCommandAcceptanceRecord["request"]["type"], request: CommandRequest, result: CommandResult): BulkRunCommandOutcome | undefined {
  if (request.family !== "run" || !("runId" in request.target) || result.commandId !== request.commandId) return undefined;
  const runId = request.target.runId, commandId = request.commandId;
  if (result.state === "pending" || result.state === "confirmation-required") return undefined;
  switch (bulkChildClass(result)) {
    case "applied": return { outcome: "applied", runId, commandId, replayed: false, detail: `${type} recorded` };
    case "conflict": return result.state === "conflict" ? { outcome: "conflict", runId, commandId, currentVersion: result.currentVersion, detail: result.message } : undefined;
    case "refused": return result.state === "rejected" ? { outcome: "refused", runId, commandId, code: result.code, detail: result.message } : undefined;
    case "errored": return result.state === "rejected" ? { outcome: "errored", runId, commandId, detail: result.message } : undefined;
  }
}

function indexChildren(bulkCommandId: string, children: readonly CommandNotice[]) {
  const byRun = new Map<string, CommandNotice>();
  for (const child of children) {
    if (child.request.family !== "run" || !("runId" in child.request.target)) return undefined;
    const runId = child.request.target.runId;
    if (byRun.has(runId) || child.request.commandId !== deriveBulkChildCommandId(bulkCommandId, runId)) return undefined;
    byRun.set(runId, child);
  }
  return byRun;
}
