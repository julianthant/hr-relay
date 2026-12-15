import type { DatabaseSync } from "node:sqlite";
import type { RunQueuedWire, SpanEventWire } from "../../../models/events/span-wire.js";
import { RunResultRecordSchema, terminalEvidenceResult } from "../../../models/run/result.js";
import { AuthorityCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { commandFromRow } from "./command-record-row.js";
import { DelegationRefreshRequestSchema } from "./delegation-contracts.js";
import { nativeOrdinaryRecordFromRow } from "./native-record-row.js";
import { runSettlementContext } from "./run-settlement-row.js";
import { createRunStateFacts, type RunStepFact } from "./run-state-facts.js";

type SpanEvent = Exclude<SpanEventWire, RunQueuedWire>;
type RunEnd = Readonly<{ endedAtMs: number; outcome: string; claimGeneration: number | undefined; workerId: string | undefined;
  failureId: string | undefined }>;
type SegmentClaim = Readonly<{ generation: number; atMs: number; untilMs: number; attempt: number; workerId: string; joinSteps: RunStepFact[] }>;
type Settled = RunEnd & Readonly<{ version: number; runClaimGeneration: number }>;
type TerminalSegment = Readonly<{ end: Settled | undefined; reopen: readonly SegmentClaim[] | undefined }>;
export type TerminalSegments = readonly TerminalSegment[];
export type TerminalReopens = ReadonlyMap<string, TerminalSegments>;
export type TerminalReopenState = { closed: (RunEnd & Readonly<{ index: number }>) | undefined; ends: number; refreshed: boolean };

function auditOf(database: DatabaseSync, commandId: string) {
  const row = database.prepare("SELECT * FROM command_audits WHERE command_id=?").get(commandId);
  const audit = row === undefined ? undefined : AuthorityCommandAuditRecordSchema.parse(nativeOrdinaryRecordFromRow("command_audits", row));
  return audit !== undefined && "kind" in audit && audit.kind === "run-lifecycle" ? audit : undefined;
}

function lifecycleCommands(database: DatabaseSync, runId: string, commandId: string | null) {
  return database.prepare(`SELECT * FROM commands WHERE family='run-lifecycle' AND target_id=?
    AND (id=? OR json_extract(request_json,'$.operation')='delegation-refresh') ORDER BY id`).all(runId, commandId)
    .map(row => RunLifecycleCommandRecordSchema.parse(commandFromRow(row)));
}

type LifecycleEvidence = Readonly<{ commandId: string; auditId: string; appliedVersion: number; outcome: string }>;
type TerminalRun = ReturnType<typeof runSettlementContext>;

function appliedCancellation(database: DatabaseSync, run: TerminalRun, evidence: LifecycleEvidence): boolean {
  const command = lifecycleCommands(database, run.envelope.runId, evidence.commandId).find(entry => entry.commandId === evidence.commandId);
  const audit = auditOf(database, evidence.commandId);
  if (command === undefined || audit?.result.kind !== "run" || run.lifecycle.state !== "terminal") return false;
  const result = audit.result, lifecycle = run.lifecycle;
  return [canonicalJsonStringify(audit.request) === canonicalJsonStringify(command), audit.auditId === evidence.auditId,
    result.runId === run.envelope.runId, result.appliedVersion === run.version, evidence.appliedVersion === run.version,
    evidence.outcome === lifecycle.outcome, result.terminal?.outcome === lifecycle.outcome, result.terminal?.endedAt === lifecycle.endedAt].every(Boolean);
}

function settledEnd(database: DatabaseSync, row: unknown): Settled | undefined {
  const run = runSettlementContext(row);
  if (run.lifecycle.state !== "terminal") return undefined;
  const evidence = terminalEvidenceResult(RunResultRecordSchema.parse(nativeOrdinaryRecordFromRow("run_results", row)));
  if (evidence?.kind === "lifecycle-evidence" && !appliedCancellation(database, run, evidence)) return undefined;
  return { version: run.version, runClaimGeneration: run.claimGeneration, endedAtMs: Date.parse(run.lifecycle.endedAt),
    outcome: run.lifecycle.outcome, claimGeneration: run.completion?.claim.claimGeneration, workerId: run.completion?.claim.workerId,
    failureId: run.lifecycle.outcome === "failed" ? run.lifecycle.failureId : undefined };
}

function appliedRefreshes(database: DatabaseSync, runId: string): Map<number, number> {
  const applied = new Map<number, number>();
  for (const command of lifecycleCommands(database, runId, null)) {
    const request = DelegationRefreshRequestSchema.parse(command.request);
    const audit = auditOf(database, command.commandId);
    if (request.phase !== "admit" || request.previous.kind !== "terminal" || audit?.result.kind !== "run"
      || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command) || audit.result.runId !== request.runId
      || audit.result.appliedVersion !== request.expectedVersion + 1) continue;
    applied.set(request.previous.appliedVersion, Date.parse(audit.completedAt));
  }
  return applied;
}

function reopenedClaims(claims: readonly SegmentClaim[], settled: Settled, next: Settled | undefined, refreshedAtMs: number) {
  const owned = claims.filter(claim => claim.generation > settled.runClaimGeneration
    && (next === undefined || claim.generation <= next.runClaimGeneration && claim.atMs <= next.endedAtMs) && claim.atMs >= refreshedAtMs);
  const complete = next === undefined || settled.runClaimGeneration + owned.length === next.runClaimGeneration && next.endedAtMs >= refreshedAtMs;
  return complete && owned.every((claim, index) => claim.generation === settled.runClaimGeneration + index + 1) ? owned : undefined;
}

function readClaimFacts(database: DatabaseSync, runId: string): SegmentClaim[] {
  const claims: SegmentClaim[] = [];
  for (const { fact } of createRunStateFacts(database).list(runId)) {
    if (fact.kind === "claimed") {
      const atMs = Date.parse(fact.at), previous = claims.at(-1);
      if (previous !== undefined) claims[claims.length - 1] = { ...previous, untilMs: atMs };
      claims.push({ generation: claims.length + 1, atMs, untilMs: Number.POSITIVE_INFINITY, attempt: fact.attempt, workerId: fact.workerId, joinSteps: [] });
    } else if ((fact.kind === "step-started" || fact.kind === "step-finished") && fact.execution.includes("#join-")) {
      claims.at(-1)?.joinSteps.push(fact);
    }
  }
  return claims;
}

export function readTerminalSegments(database: DatabaseSync, runId: string): TerminalSegments {
  const settled = database.prepare("SELECT * FROM run_results WHERE run_id=? ORDER BY settlement_version").all(runId)
    .map(row => settledEnd(database, row));
  const refreshes = appliedRefreshes(database, runId);
  const claims = refreshes.size === 0 ? [] : readClaimFacts(database, runId);
  return settled.map((end, index) => {
    const refreshedAtMs = end === undefined ? undefined : refreshes.get(end.version);
    return { end, reopen: end === undefined || refreshedAtMs === undefined ? undefined
      : reopenedClaims(claims, end, settled[index + 1], refreshedAtMs) };
  });
}

export function loadTerminalSegments(memo: Map<string, TerminalSegments>, runId: string, read: ((runId: string) => TerminalSegments) | undefined,
  due: boolean): void {
  if (due && read !== undefined && !memo.has(runId)) memo.set(runId, read(runId));
}

function matchesEnd(segment: TerminalSegment | undefined, end: RunEnd): boolean {
  return segment?.end !== undefined && segment.end.endedAtMs === end.endedAtMs && segment.end.outcome === end.outcome
    && segment.end.claimGeneration === end.claimGeneration && segment.end.workerId === end.workerId && segment.end.failureId === end.failureId;
}

function pathGeneration(event: SpanEvent, rootPrefix: string): number | undefined {
  const path = "spanPath" in event && event.spanPath.startsWith(rootPrefix) ? event.spanPath.slice(rootPrefix.length) : "";
  const generation = /^[^/#]+#([1-9]\d*)\.[1-9]\d*(?:\/|$)/u.exec(path)?.[1];
  return generation === undefined ? undefined : Number(generation);
}

function matchesJoinStep(event: SpanEvent, fact: RunStepFact): boolean {
  if ((event.t !== "span.started" && event.t !== "span.ended") || event.kind !== "task") return false;
  if (fact.execution !== event.spanPath || fact.at !== event.ts || fact.attempt !== event.attempt) return false;
  return event.t === "span.started" ? fact.kind === "step-started" && fact.name === event.name
    : fact.kind === "step-finished" && fact.outcome === event.outcome && fact.notRunReason === (event.notRunReason ?? null);
}

function claimedBy(claims: readonly SegmentClaim[], event: SpanEvent, rootPrefix: string): boolean {
  const atMs = Date.parse(event.ts);
  if (event.t === "run.claimed") return claims.some(claim => claim.generation === event.claimGeneration && claim.atMs === atMs
    && claim.workerId === event.workerId && claim.attempt === event.attempt);
  if (event.t !== "data.observed" && !((event.t === "span.started" || event.t === "span.ended") && event.kind === "task")) return false;
  const generation = pathGeneration(event, rootPrefix);
  return "attempt" in event && claims.some(claim => claim.atMs <= atMs && atMs <= claim.untilMs && claim.attempt === event.attempt
    && (claim.generation === generation || claim.joinSteps.some(fact => matchesJoinStep(event, fact))));
}

export function admitAfterTerminal(segments: TerminalSegments | undefined, state: TerminalReopenState, event: SpanEvent, rootPrefix: string): boolean {
  const { closed } = state;
  const segment = closed === undefined ? undefined : segments?.[closed.index];
  if (closed === undefined || !matchesEnd(segment, closed) || segment?.reopen === undefined) return false;
  const admitted = event.t === "span.ended" && event.kind === "run" || claimedBy(segment.reopen, event, rootPrefix);
  if (admitted) state.refreshed = true;
  return admitted;
}

export function lacksReopenedClaim(segments: TerminalSegments | undefined, state: TerminalReopenState, event: SpanEvent, rootPrefix: string): boolean {
  if (!state.refreshed || state.closed === undefined || event.t === "run.requeued" || event.t === "span.ended" && event.kind === "run") return false;
  const claims = segments?.[state.closed.index]?.reopen;
  return claims === undefined || !claimedBy(claims, event, rootPrefix);
}

export function closeRunSegment(segments: TerminalSegments | undefined, state: TerminalReopenState, end: RunEnd): boolean {
  const index = state.ends;
  const verified = !state.refreshed || matchesEnd(segments?.[index], end);
  state.ends = index + 1;
  state.refreshed = false;
  state.closed = { ...end, index };
  return verified;
}
