import { runTimelineOwnerResolver } from "../../../rules/runs/run-timeline-owner.js";
import type { DaySession } from "./day-stream-session.js";
import type { DashboardStreamEnvelope, RunNotesEnvelope, RunPanel } from "../../../models/dashboard/subscription.js";

export interface PanelNotes {
  readonly committedNotes: Map<number, RunNotesEnvelope["notes"][number]>;
  readonly behind: WeakSet<RunPanel>;
}

export function coversLogs(session: DaySession, through: Extract<DashboardStreamEnvelope, { type: "change" }>["logsThrough"]): boolean {
  if (through === undefined) return true;
  if (session.run !== through.runId) return false;
  const panel = session.deps.rows?.runPanel(through.runId);
  return panel?.state === "available" && panel.detail.runId === through.runId && panel.logsPosition !== undefined && panel.logsPosition >= through.position;
}

export function appendNotes(state: PanelNotes, base: RunPanel | undefined, current: RunPanel | undefined, notes: RunNotesEnvelope["notes"]) {
  const count = state.committedNotes.size;
  for (const note of notes) state.committedNotes.set(note.native.order, note);
  if (base === undefined) return;
  if (base.state === "available" && base.logsPosition !== undefined && current?.state === "available"
    && current.logsPosition === base.logsPosition + count && notes.length === 1 && notes[0].native.order === current.logsPosition + 1) {
    return withCommittedNotes(state, current, notes);
  }
  return withCommittedNotes(state, base);
}

export function withCommittedNotes(state: PanelNotes, panel: RunPanel, batch?: RunNotesEnvelope["notes"]): RunPanel {
  const { committedNotes } = state;
  if (panel.state !== "available" || panel.logsPosition === undefined || committedNotes.size === 0) return panel;
  const resolveOwner = runTimelineOwnerResolver(panel.detail.timeline.steps);
  const rows = [...panel.logs.rows];
  let logsPosition = panel.logsPosition;
  for (const note of batch ?? [...committedNotes.values()].sort((left, right) => left.native.order - right.native.order)) {
    const { native } = note;
    if (native.order <= panel.logsPosition || native.traceId !== panel.detail.header.traceId) {
      committedNotes.delete(native.order);
      continue;
    }
    const { nodeId } = native;
    if (native.attempt > panel.detail.header.attempt || (nodeId !== undefined && resolveOwner(nodeId).kind !== "owned")) continue;
    if (native.order === logsPosition + 1) logsPosition = native.order;
    const projected = { ...note, sequence: rows.length };
    rows.push({ kind: "note", native, logId: note.noteId, sequence: projected.sequence, note: projected });
  }
  if (rows.length === panel.logs.rows.length) return panel;
  const updated = { ...panel, logsPosition, logs: { ...panel.logs, rows } };
  if (state.behind.has(panel)) state.behind.add(updated);
  return updated;
}
