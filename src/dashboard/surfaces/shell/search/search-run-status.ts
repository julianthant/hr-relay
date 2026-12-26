import { DISPLAY_STATUS_LABELS, queueDisplayOf } from "../../../../models/dashboard/status-vocabulary.js";
import { NEEDS_DUO_LABEL, STARTING_LABEL, isNeedsDuo, isStarting, type QueueSurfaceWire } from "../../queue/queue-model.js";

export const UNOPENABLE_RUN_TAG = "Cannot open";

export function queueStatusMark(row: QueueSurfaceWire) {
  if (row.needsSaveAnswer) return { status: "parked" as const, paused: false };
  return { status: isNeedsDuo(row) ? "waiting" as const : queueDisplayOf(row.status), paused: row.pauseControl?.state === "paused" };
}

export function queueStatusWord(row: QueueSurfaceWire): string {
  if (row.needsSaveAnswer) return "Unclear save";
  if (isNeedsDuo(row)) return NEEDS_DUO_LABEL;
  if (isStarting(row)) return STARTING_LABEL;
  if (row.pauseControl?.state === "paused") return "Paused";
  if (row.pauseControl?.state === "pause-pending") return "Pausing";
  return DISPLAY_STATUS_LABELS[queueDisplayOf(row.status)];
}
