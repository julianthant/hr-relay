import type { RunQueuedWire, SpanEventWire } from "../../../models/events/types.js";
import type { readTerminalReopenEvidence } from "./delegation-refresh-rows.js";

type TerminalReopenEvidence = ReturnType<typeof readTerminalReopenEvidence>;
type TerminalReopenGrant = Readonly<{ appliedVersion: number; claimGeneration: number; closedAtMs: number; closedClaimGeneration: number | undefined }>;
export type TerminalReopens = ReadonlyMap<string, readonly TerminalReopenGrant[]>;
export type ClosedRunSegment = Readonly<{ endedAtMs: number; claimGeneration: number | undefined }>;
type SpanEvent = Exclude<SpanEventWire, RunQueuedWire>;

function terminalReopenGrants(evidence: TerminalReopenEvidence): TerminalReopenGrant[] {
  return evidence.flatMap(({ request, audit, closed }) => {
    if (request.phase !== "admit" || request.previous.kind !== "terminal" || closed?.lifecycle.state !== "terminal") return [];
    const applied = audit?.result.kind === "run" && audit.result.runId === request.runId
      && audit.result.appliedVersion === request.expectedVersion + 1 && request.previous.appliedVersion <= request.expectedVersion;
    return applied ? [{ appliedVersion: audit.result.appliedVersion, claimGeneration: request.claimGeneration,
      closedAtMs: Date.parse(closed.lifecycle.endedAt), closedClaimGeneration: closed.completion?.claim.claimGeneration }] : [];
  }).sort((left, right) => left.appliedVersion - right.appliedVersion);
}

export function loadTerminalReopens(memo: Map<string, readonly TerminalReopenGrant[]>, event: SpanEvent,
  read?: (runId: string) => TerminalReopenEvidence): void {
  if (read === undefined || event.t !== "span.ended" || event.kind !== "run" || memo.has(event.runId)) return;
  memo.set(event.runId, terminalReopenGrants(read(event.runId)));
}

export function consumeTerminalReopen(reopens: TerminalReopens, consumed: Set<number>, closed: ClosedRunSegment | undefined,
  event: SpanEvent): "reopened" | "cancelled" | undefined {
  if (closed === undefined) return undefined;
  const grant = (reopens.get(event.runId) ?? []).find(candidate => !consumed.has(candidate.appliedVersion)
    && candidate.closedAtMs === closed.endedAtMs && candidate.closedClaimGeneration === closed.claimGeneration);
  if (grant === undefined) return undefined;
  const outcome = event.t === "run.claimed" && event.claimGeneration !== undefined && event.claimGeneration > grant.claimGeneration ? "reopened"
    : event.t === "span.ended" && event.kind === "run" && event.claimGeneration === undefined && event.outcome === "cancelled" ? "cancelled" : undefined;
  if (outcome !== undefined) consumed.add(grant.appliedVersion);
  return outcome;
}
