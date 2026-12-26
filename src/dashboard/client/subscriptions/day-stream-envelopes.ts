import type { DashboardDayWire } from "../../../models/dashboard/projection.js";
import type { DashboardStreamEnvelope } from "../../../models/dashboard/subscription.js";
import { coversLogs } from "./run-panel-notes.js";
import { applyMonthCountResult, snapshotMonthCounts } from "./month-counts.js";
import { applyDashboardDayPatch } from "../queries/day-state.js";
import { DashboardClientError, protocolError } from "../errors.js";
import { clearHeld, enter, enterWaiting, stop, type DaySession, type StreamPhase } from "./day-stream-session.js";

type EnvelopeOf<Type extends DashboardStreamEnvelope["type"]> = Extract<DashboardStreamEnvelope, { type: Type }>;

const CURSOR_PATTERN = /^pc:([1-9]\d*)$/;

function requireGreeted(session: DaySession): Extract<StreamPhase, { phase: "greeted" }> | undefined {
  const { phase } = session;
  if (phase.phase === "stopped") return undefined;
  if (phase.phase !== "greeted") {
    stop(session, protocolError("day-stream-hello-missing"));
    return undefined;
  }
  return phase;
}

function cursorNumber(session: DaySession, cursor: string): number | undefined {
  const match = CURSOR_PATTERN.exec(cursor);
  if (match === null) {
    stop(session, protocolError(`envelope carries malformed cursor ${cursor}`));
    return undefined;
  }
  return Number(match[1]);
}

function revisionIn(held: DashboardDayWire): (runId: string) => number | undefined {
  return runId => held.queueSurfaces.find(row => row.runId === runId)?.rowRevision;
}

function applyHello(session: DaySession, envelope: EnvelopeOf<"hello">): void {
  const current = session.phase;
  if (current.phase !== "open" && current.phase !== "greeted") return;
  const previous = session.baseline.authority;
  const differs = previous !== undefined && (
    envelope.projectionGeneration !== previous.generation || envelope.descriptorHash !== previous.descriptorHash
  );
  const held = differs ? undefined : session.baseline.held;
  if (differs) session.deps.rows?.reset();
  session.baseline = {
    authority: { generation: envelope.projectionGeneration, descriptorHash: envelope.descriptorHash },
    ...(held === undefined ? {} : { held }),
  };
  const health = current.phase === "greeted" ? current.health : "pending";
  enter(session, { phase: "greeted", identity: current.identity, stream: current.stream, health });
  if (differs && session.phase.phase === "greeted") {
    session.deps.onState({ state: "connecting" });
    if (health !== "pending") session.deps.onState({ state: health });
  }
}

function applyHealth(session: DaySession, envelope: EnvelopeOf<"health">): void {
  const greeted = requireGreeted(session);
  if (greeted === undefined) return;
  enter(session, { phase: "greeted", identity: greeted.identity, stream: greeted.stream, health: envelope.state }, { state: envelope.state });
}

function publicationRefusal(session: DaySession, envelope: EnvelopeOf<"notification-publication">, health: string): string | undefined {
  const { authority, held } = session.baseline;
  if (authority === undefined
      || envelope.day !== session.day
      || envelope.descriptorHash !== authority.descriptorHash
      || envelope.projectionGeneration !== authority.generation) return "notification-publication-authority-mismatch";
  if (held === undefined || health !== "live") return "notification-publication-baseline-missing";
  return undefined;
}

function applyPublication(session: DaySession, envelope: EnvelopeOf<"notification-publication">): void {
  const greeted = requireGreeted(session);
  if (greeted === undefined) return;
  const refusal = publicationRefusal(session, envelope, greeted.health);
  if (refusal !== undefined) {
    stop(session, protocolError(refusal));
    return;
  }
  const { publications, rows } = session.deps;
  if (publications === undefined) return;
  if (envelope.publication.actorId !== publications.actorId) {
    stop(session, protocolError("notification-publication-actor-mismatch"));
    return;
  }
  if (session.published.has(envelope.publication.sourceId)) return;
  session.published.add(envelope.publication.sourceId);
  rows?.applyNotification(envelope.listed);
  publications.onPublication({ publication: envelope.publication, listed: envelope.listed, target: envelope.target });
}

function snapshotRefusal(session: DaySession, envelope: EnvelopeOf<"snapshot">): string | undefined {
  const { authority } = session.baseline;
  if (envelope.payload.day !== session.day) return "day-request-identity-mismatch";
  if (authority === undefined
      || envelope.payload.descriptorHash !== authority.descriptorHash
      || envelope.payload.projectionGeneration !== authority.generation) return "day-stream-authority-mismatch";
  if (envelope.payload.snapshotCursor !== envelope.cursor) return "day-stream-cursor-mismatch";
  return undefined;
}

function applySnapshot(session: DaySession, envelope: EnvelopeOf<"snapshot">): void {
  if (requireGreeted(session) === undefined) return;
  const cursor = cursorNumber(session, envelope.cursor);
  if (cursor === undefined || session.phase.phase !== "greeted") return;
  const authority = session.baseline.authority;
  const refusal = snapshotRefusal(session, envelope);
  if (refusal !== undefined) {
    stop(session, protocolError(refusal));
    return;
  }
  if (authority === undefined) return;
  if (session.baseline.held !== undefined && cursor < session.baseline.held.cursorNumber) return;
  session.baseline = { authority, held: { snapshot: envelope.payload, cursorNumber: cursor, cursorId: envelope.cursor } };
  session.deps.rows?.apply(envelope.rows, revisionIn(envelope.payload));
  session.monthCountState = snapshotMonthCounts(envelope);
  session.deps.onDay(envelope.payload, envelope.cursor, session.monthCountState);
}

function restart(session: DaySession, keep?: true): void {
  clearHeld(session, keep);
  enterWaiting(session, false, keep);
}

function patchedDay(session: DaySession, held: DashboardDayWire, envelope: EnvelopeOf<"change">): DashboardDayWire | undefined {
  if (envelope.day === undefined) return held;
  let patched: DashboardDayWire | undefined;
  try {
    patched = applyDashboardDayPatch(held, envelope.day);
  } catch (error) {
    if (!(error instanceof DashboardClientError && error.kind === "protocol")) throw error;
    restart(session);
  }
  return patched;
}

function changeCursors(session: DaySession, envelope: EnvelopeOf<"change">): { cursor: number; after: number } | undefined {
  const cursor = cursorNumber(session, envelope.cursor);
  if (cursor === undefined || session.phase.phase !== "greeted") return undefined;
  const after = cursorNumber(session, envelope.after);
  if (after === undefined || session.phase.phase !== "greeted") return undefined;
  return { cursor, after };
}

function applyChange(session: DaySession, envelope: EnvelopeOf<"change">): void {
  if (requireGreeted(session) === undefined) return;
  const cursors = changeCursors(session, envelope);
  if (cursors === undefined) return;
  const { cursor, after } = cursors;
  const held = session.baseline.held;
  if (held !== undefined && cursor <= held.cursorNumber) return;
  if (held === undefined || after > held.cursorNumber) return restart(session);
  if (!coversLogs(session, envelope.logsThrough)) return restart(session, true);
  const patched = patchedDay(session, held.snapshot, envelope);
  if (patched === undefined) return;
  let next: DashboardDayWire = patched;
  if (envelope.monthCountResult !== undefined) ({ day: next, state: session.monthCountState } = applyMonthCountResult(next, envelope.monthCountResult));
  const authority = session.baseline.authority;
  session.baseline = {
    ...(authority === undefined ? {} : { authority }),
    held: { snapshot: next, cursorNumber: cursor, cursorId: envelope.cursor },
  };
  session.deps.rows?.apply(envelope.rows, revisionIn(next));
  if (envelope.day !== undefined || envelope.monthCountResult !== undefined) session.deps.onDay(next, envelope.cursor, session.monthCountState);
}

function applyRunNotes(session: DaySession, envelope: EnvelopeOf<"run-notes">): void {
  if (requireGreeted(session) === undefined) return;
  if (envelope.runId !== session.run || envelope.projectionGeneration !== session.baseline.authority?.generation || session.baseline.held === undefined) {
    stop(session, protocolError("run-notes-stream-authority-mismatch"));
    return;
  }
  session.deps.rows?.applyRunNotes(envelope);
}

function applyResetRequired(session: DaySession): void {
  if (requireGreeted(session) === undefined) return;
  restart(session);
}

export function handleEnvelope(session: DaySession, envelope: DashboardStreamEnvelope): void {
  switch (envelope.type) {
    case "hello": return applyHello(session, envelope);
    case "health": return applyHealth(session, envelope);
    case "reset-required": return applyResetRequired(session);
    case "notification-publication": return applyPublication(session, envelope);
    case "run-notes": return applyRunNotes(session, envelope);
    case "snapshot": return applySnapshot(session, envelope);
    case "change": return applyChange(session, envelope);
    default: {
      const unexpected: never = envelope;
      throw protocolError(`unhandled stream envelope ${JSON.stringify(unexpected)}`);
    }
  }
}
