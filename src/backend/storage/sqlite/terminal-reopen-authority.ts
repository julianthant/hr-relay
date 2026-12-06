import type { DatabaseSync } from "node:sqlite";
import type { RunQueuedWire, SpanEventWire } from "../../../models/events/types.js";
import { RunLifecycleCommandRecordSchema } from "../../../rules/commands/commands.js";
import { commandFromRow } from "./command-record-row.js";
import { DelegationRefreshRequestSchema } from "./delegation-contracts.js";

type TerminalReopen = Readonly<{ recordedAtMs: number; claimGeneration: number }>;
export type TerminalReopens = ReadonlyMap<string, readonly TerminalReopen[]>;

export function readTerminalReopens(database: DatabaseSync): TerminalReopens {
  const reopens = new Map<string, TerminalReopen[]>();
  const rows = database.prepare(`SELECT * FROM commands WHERE family='run-lifecycle' AND state='succeeded'
    AND json_extract(request_json,'$.operation')='delegation-refresh' AND json_extract(request_json,'$.request.phase')='admit'
    AND json_extract(request_json,'$.request.previous.kind')='terminal' ORDER BY id`).all();
  for (const row of rows) {
    const command = RunLifecycleCommandRecordSchema.parse(commandFromRow(row));
    const request = DelegationRefreshRequestSchema.parse(command.request);
    if (request.phase !== "admit" || request.previous.kind !== "terminal") throw new Error("terminal-reopen-command-mismatch");
    const owned = reopens.get(request.runId) ?? [];
    owned.push({ recordedAtMs: Date.parse(command.recordedAt), claimGeneration: request.claimGeneration });
    reopens.set(request.runId, owned.sort((left, right) => left.recordedAtMs - right.recordedAtMs));
  }
  return reopens;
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
