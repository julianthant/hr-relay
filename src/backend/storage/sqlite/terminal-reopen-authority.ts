import type { DatabaseSync } from "node:sqlite";
import type { RunQueuedWire, SpanEventWire } from "../../../models/events/types.js";
import { commandFromRow, readDelegationRefreshRecords } from "./command-record-row.js";
import { DelegationRefreshRequestSchema } from "./delegation-contracts.js";
import { readRunSettlementRow, runSettlementContext } from "./run-settlement-row.js";
import { createRunStateFacts } from "./run-state-facts.js";

type TerminalReopenGrant = Readonly<{ appliedVersion: number; claimGeneration: number; issuedThrough: number;
  closedAtMs: number; closedClaimGeneration: number | undefined }>;
export type TerminalReopens = ReadonlyMap<string, readonly TerminalReopenGrant[]>;
export type TerminalReopenState = { closed: Readonly<{ endedAtMs: number; claimGeneration: number | undefined }> | undefined; readonly consumed: Set<number> };
type SpanEvent = Exclude<SpanEventWire, RunQueuedWire>;

export function readTerminalReopenEvidence(database: DatabaseSync, runId: string): TerminalReopenGrant[] {
  const issuedThrough = createRunStateFacts(database).list(runId).filter(row => row.fact.kind === "claimed").length;
  return readDelegationRefreshRecords(database, runId, row => commandFromRow(row)).flatMap(({ command, audit }) => {
    const request = DelegationRefreshRequestSchema.parse(command.request);
    const result = audit?.result;
    if (request.phase !== "admit" || request.previous.kind !== "terminal" || result?.kind !== "run" || result.runId !== request.runId
      || result.appliedVersion !== request.expectedVersion + 1 || request.previous.appliedVersion > request.expectedVersion) return [];
    const settlement = readRunSettlementRow(database, request.runId, request.previous.appliedVersion);
    const closed = settlement === undefined ? undefined : runSettlementContext(settlement);
    return closed?.lifecycle.state === "terminal" ? [{ appliedVersion: result.appliedVersion, claimGeneration: request.claimGeneration, issuedThrough,
      closedAtMs: Date.parse(closed.lifecycle.endedAt), closedClaimGeneration: closed.completion?.claim.claimGeneration }] : [];
  }).sort((left, right) => left.appliedVersion - right.appliedVersion);
}

export function loadTerminalReopens(memo: Map<string, readonly TerminalReopenGrant[]>, runId: string, event: SpanEvent,
  read?: (runId: string) => readonly TerminalReopenGrant[]): void {
  if (read === undefined || event.t !== "span.ended" || event.kind !== "run" || memo.has(runId)) return;
  memo.set(runId, read(runId));
}

function claimGenerationOf(event: SpanEvent, rootPrefix: string): number | undefined {
  if (event.t === "span.ended" && event.kind === "run") return event.claimGeneration;
  const path = "spanPath" in event && event.spanPath.startsWith(rootPrefix) ? event.spanPath.slice(rootPrefix.length) : "";
  const generation = /^[^/#]+#([1-9]\d*)\.[1-9]\d*(?:\/|$)/u.exec(path)?.[1];
  return generation === undefined ? undefined : Number(generation);
}

export function admitAfterTerminal(grants: readonly TerminalReopenGrant[], state: TerminalReopenState, event: SpanEvent,
  rootPrefix: string): "reopened" | "cancelled" | undefined {
  const { closed } = state;
  const grant = closed === undefined ? undefined : grants.find(candidate => !state.consumed.has(candidate.appliedVersion)
    && candidate.closedAtMs === closed.endedAtMs && candidate.closedClaimGeneration === closed.claimGeneration);
  if (grant === undefined) return undefined;
  if (event.t === "span.ended" && event.kind === "run" && event.claimGeneration === undefined) {
    if (event.outcome !== "cancelled") return undefined;
    state.consumed.add(grant.appliedVersion);
    return "cancelled";
  }
  const generation = claimGenerationOf(event, rootPrefix);
  if (generation === undefined || generation <= grant.claimGeneration || generation > grant.issuedThrough) return undefined;
  state.consumed.add(grant.appliedVersion);
  return "reopened";
}
