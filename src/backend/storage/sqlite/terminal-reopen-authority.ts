import type { RunQueuedWire, SpanEventWire } from "../../../models/events/types.js";
import type { readDelegationRefreshCommands } from "./authority-run-evidence.js";
import { DelegationRefreshRequestSchema } from "./delegation-contracts.js";

export type TerminalReopen = Readonly<{ recordedAtMs: number; claimGeneration: number }>;
export type TerminalReopens = ReadonlyMap<string, readonly TerminalReopen[]>;

export function terminalReopensOf(commands: ReturnType<typeof readDelegationRefreshCommands>): TerminalReopen[] {
  return commands.flatMap((command) => {
    const request = DelegationRefreshRequestSchema.parse(command.request);
    return request.phase === "admit" && request.previous.kind === "terminal"
      ? [{ recordedAtMs: Date.parse(command.recordedAt), claimGeneration: request.claimGeneration }] : [];
  }).sort((left, right) => left.recordedAtMs - right.recordedAtMs);
}

export function loadTerminalReopens(memo: Map<string, readonly TerminalReopen[]>, event: Exclude<SpanEventWire, RunQueuedWire>,
  pending: TerminalReopen[], refreshes?: (runId: string) => ReturnType<typeof readDelegationRefreshCommands>): void {
  if (refreshes === undefined || event.t !== "span.ended" || event.kind !== "run" || memo.has(event.runId)) return;
  const loaded = terminalReopensOf(refreshes(event.runId));
  memo.set(event.runId, loaded);
  pending.push(...loaded);
}

export function pendingTerminalReopens(reopens: TerminalReopens, runId: string): TerminalReopen[] {
  return [...reopens.get(runId) ?? []];
}

function claimGenerationOf(event: Exclude<SpanEventWire, RunQueuedWire>, rootPrefix: string): number | undefined {
  if (event.t === "run.claimed" || (event.t === "span.ended" && event.kind === "run")) return event.claimGeneration;
  const path = "spanPath" in event && event.spanPath.startsWith(rootPrefix) ? event.spanPath.slice(rootPrefix.length) : "";
  const generation = /^[^/#]+#([1-9]\d*)\.[1-9]\d*(?:\/|$)/u.exec(path)?.[1];
  return generation === undefined ? undefined : Number(generation);
}

export function consumeTerminalReopen(pending: TerminalReopen[], window: Readonly<{ endedAtMs: number; eventAtMs: number }>,
  event: Exclude<SpanEventWire, RunQueuedWire>, rootPrefix: string): boolean {
  if ((event.t === "span.started" || event.t === "span.ended") && event.kind === "task") return false;
  const index = pending.findIndex(reopen => reopen.recordedAtMs >= window.endedAtMs && reopen.recordedAtMs <= window.eventAtMs);
  const reopen = pending[index];
  if (reopen === undefined) return false;
  const generation = claimGenerationOf(event, rootPrefix);
  if (generation !== undefined && generation <= reopen.claimGeneration) return false;
  pending.splice(0, index + 1);
  return true;
}
