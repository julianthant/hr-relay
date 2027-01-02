import type { CommandRecoveryEntry } from "../surfaces/shared/actions/command-recovery-model.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import type { CommandExecutionScope, RetainedCommandAttempt } from "./commands/command-executor.js";
import { attemptUnresolved } from "./commands/command-outcome.js";

const NOTHING_TO_RECOVER: readonly CommandRecoveryEntry[] = Object.freeze([]);

type RecoveryContext = Readonly<{ scope: CommandExecutionScope; labels: ReadonlyMap<string, string>; rows: readonly QueueSurfaceWire[] | undefined }>;

function inFlightHere({ state, scope }: RetainedCommandAttempt, current: CommandExecutionScope): boolean {
  return state === "pending" && scope.client === current.client && scope.authority === current.authority && scope.dayRequest === current.dayRequest;
}

function unrecoveredEntry({ request }: RetainedCommandAttempt, { labels, rows }: RecoveryContext): CommandRecoveryEntry | undefined {
  const inFlightKey = request.commandId;
  const save = request.type === "answer-parked-write" || request.type === "resolve-write-absent";
  const label = labels.get(inFlightKey) ?? (save ? "Save answer" : request.type);
  const titled = (target: Readonly<{ runId: string; expectedVersion: number }>, unnamed: string) =>
    ({ runId: target.runId, expectedVersion: target.expectedVersion, title: rows?.find(row => row.runId === target.runId)?.title ?? unnamed });
  if ("targets" in request) {
    return request.type === "bump" ? undefined : { inFlightKey, label, targets: request.targets.map(target => titled(target, `run ${target.runId}`)) };
  }
  switch (request.family) {
    case "application": return { inFlightKey, label, targets: request.payload.targets.map(target => titled(target, target.runId)) };
    case "workflow-batch": return { inFlightKey, label: "Queue grouping", targets: [],
      detail: `Batch ${request.target.batchId} · revision ${request.target.expectedVersion} · grouping ${request.payload.groupInQueue ? "on" : "off"}` };
    case "run": case "gate": return { inFlightKey, label, targets: [titled(request.target, `run ${request.target.runId}`)] };
    default: return undefined;
  }
}

export function commandRecoveryEntries(attempts: readonly RetainedCommandAttempt[], context: RecoveryContext): readonly CommandRecoveryEntry[] {
  const entries = attempts.flatMap(attempt => {
    if (inFlightHere(attempt, context.scope) || attempt.scope.actorId !== context.scope.actorId || !attemptUnresolved(attempt)) return [];
    const entry = unrecoveredEntry(attempt, context);
    return entry === undefined ? [] : [entry];
  });
  return entries.length === 0 ? NOTHING_TO_RECOVER : entries;
}
