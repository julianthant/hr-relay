import { z } from "zod";
import type { DashboardDayWire } from "../../../models/dashboard/projection.js";
import { advanceQueueRevision } from "../../../models/dashboard/queue-revision.js";
import { DashboardDayPatchSchema } from "../../../models/dashboard/subscription.js";
import { protocolError } from "../errors.js";

export type DashboardDayPatch = z.infer<typeof DashboardDayPatchSchema>;

function advanceRevision(day: DashboardDayWire, patch: Extract<DashboardDayPatch, { operation: "advance-queue-revision" }>): DashboardDayWire {
  const index = day.queueSurfaces.findIndex((surface) => surface.runId === patch.target.runId);
  const held = day.queueSurfaces[index];
  if (held === undefined || held.rowRevision >= patch.target.rowRevision) return day;
  const queueSurfaces = [...day.queueSurfaces];
  queueSurfaces[index] = advanceQueueRevision(held, { rowRevision: patch.target.rowRevision, updatedAt: patch.updatedAt });
  return { ...day, queueSurfaces };
}

export function applyDashboardDayPatch(day: DashboardDayWire, patch: DashboardDayPatch): DashboardDayWire {
  const parsed = DashboardDayPatchSchema.parse(patch);
  if (parsed.operation === "advance-queue-revision") return advanceRevision(day, parsed);
  const index = day.queueSurfaces.findIndex((surface) => surface.runId === parsed.target.runId);

  if (parsed.operation !== "replace-queue-surface") {
    if (index === -1) {
      throw protocolError(`patch removes run ${parsed.target.runId}, which this snapshot does not hold`);
    }
    const queueSurfaces = day.queueSurfaces.filter((surface) => surface.runId !== parsed.target.runId);
    return {
      ...day, queueSurfaces,
      ...(day.attemptHistory === undefined ? {} : { attemptHistory: day.attemptHistory.filter(entry => entry.runId !== parsed.target.runId) }),
    };
  }

  if (index === -1) {
    throw protocolError(`patch replaces run ${parsed.target.runId}, which this snapshot does not hold`);
  }
  const existing = day.queueSurfaces[index];
  if (parsed.replacement.rowRevision < existing.rowRevision) {
    return day;
  }
  const queueSurfaces = [...day.queueSurfaces];
  queueSurfaces[index] = parsed.replacement;
  return { ...day, ...parsed.counts, queueSurfaces,
    ...(day.attemptHistory === undefined ? {} : { attemptHistory: day.attemptHistory.map(entry => entry.runId === parsed.target.runId
      ? { runId: parsed.replacement.runId, startedAt: parsed.replacement.startedAt, endedAt: parsed.replacement.endedAt } : entry) }),
  };
}
