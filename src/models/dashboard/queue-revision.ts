import type { ActionDescriptorWire } from "./actions.js";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "./projection.js";

export interface QueueRowRevision {
  readonly rowRevision: number;
  readonly updatedAt: string;
}

function advanceAction(action: ActionDescriptorWire, runId: string, expectedVersion: number): object {
  if (action.kind === "navigation") {
    return action.navigate.kind === "rerun" ? { ...action, navigate: { ...action.navigate, expectedVersion } } : action;
  }
  const { checkTarget, workbookTarget, referenceTarget } = action;
  return { ...action, expectedVersion,
    ...(checkTarget?.runId === runId ? { checkTarget: { ...checkTarget, runVersion: expectedVersion } } : {}),
    ...(workbookTarget?.runId === runId ? { workbookTarget: { ...workbookTarget, expectedVersion } } : {}),
    ...(referenceTarget?.runId === runId ? { referenceTarget: { ...referenceTarget, expectedVersion } } : {}) };
}

export function advanceQueueRevision(row: QueueSurfaceWire, revision: QueueRowRevision): QueueSurfaceWire {
  const expectedVersion = revision.rowRevision;
  return QueueSurfaceWireSchema.parse({ ...row, rowRevision: expectedVersion, updatedAt: revision.updatedAt,
    ...(row.pauseControl === undefined ? {} : { pauseControl: { ...row.pauseControl, expectedVersion } }),
    actions: row.actions.map(action => advanceAction(action, row.runId, expectedVersion)) });
}
