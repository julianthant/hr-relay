import { runTimelineOwnerResolver } from "../../../rules/runs/run-timeline-owner.js";
import type { RunNotesEnvelope, RunPanel } from "../../../models/dashboard/subscription.js";

export interface PanelNotes {
  readonly committedNotes: Map<number, RunNotesEnvelope["notes"][number]>;
  readonly behind: WeakSet<RunPanel>;
}

export function withCommittedNotes(state: PanelNotes, panel: RunPanel): RunPanel {
  const { committedNotes } = state;
  if (panel.state !== "available" || panel.logsPosition === undefined || panel.logs.rows === undefined || committedNotes.size === 0) return panel;
  const resolveOwner = runTimelineOwnerResolver(panel.detail.timeline.steps);
  const rows = [...panel.logs.rows], notes = [...panel.logs.notes];
  for (const note of [...committedNotes.values()].sort((left, right) => left.native.order - right.native.order)) {
    const { native } = note;
    if (native.order <= panel.logsPosition || native.traceId !== panel.detail.header.traceId) {
      committedNotes.delete(native.order);
      continue;
    }
    const { nodeId } = native;
    if (native.attempt > panel.detail.header.attempt || (nodeId !== undefined && resolveOwner(nodeId).kind !== "owned")) continue;
    const projected = { ...note, sequence: rows.length };
    rows.push({ kind: "note", native, logId: note.noteId, sequence: projected.sequence, note: projected });
    notes.push(projected);
  }
  if (rows.length === panel.logs.rows.length) return panel;
  const updated = { ...panel, logs: { ...panel.logs, rows, notes } };
  if (state.behind.has(panel)) state.behind.add(updated);
  return updated;
}
