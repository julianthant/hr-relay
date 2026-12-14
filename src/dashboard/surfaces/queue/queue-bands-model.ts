import { dsStatusOf, type ProposedStatus } from "../shared/status/status-model.js";
import type { QueueSurfaceWire } from "./queue-model.js";

export type QueueSortKey = "attention" | "newest" | "oldest" | "longest";
export type QueueOrder = Exclude<QueueSortKey, "attention">;
export type QueueBandKey = "attention" | "active" | "queued" | "finished";
export type QueueSortRow = Pick<QueueSurfaceWire, "status" | "startedAt" | "endedAt">;

export const QUEUE_SORTS: readonly { key: QueueSortKey; label: string; note: string }[] = [
  { key: "attention", label: "Attention first", note: "Needs-you runs stay on top." },
  { key: "newest", label: "Newest first", note: "Most recently started first." },
  { key: "oldest", label: "Oldest first", note: "Earliest started first." },
  { key: "longest", label: "Longest running", note: "Longest duration first." },
];

export const BAND_LABEL: Record<QueueBandKey, string> = {
  attention: "Needs you",
  active: "Active",
  queued: "Queued",
  finished: "Finished today",
};

export const BAND_ORDER: QueueBandKey[] = ["attention", "active", "queued", "finished"];

export function bandOf(status: ProposedStatus): QueueBandKey {
  if (status === "waiting" || status === "parked" || status === "failed" || status === "interrupted") return "attention";
  if (status === "running" || status === "cancelling") return "active";
  if (status === "queued") return "queued";
  return "finished";
}

function elapsedMs(surface: QueueSortRow, nowIso: string): number {
  const started = Date.parse(surface.startedAt);
  const ended = surface.endedAt.state === "present" ? Date.parse(surface.endedAt.value) : Date.parse(nowIso);
  return Math.max(0, ended - started);
}

export function sortQueueBand<Row extends QueueSortRow>(
  rows: readonly Row[],
  order: QueueOrder,
  nowIso: string,
): readonly Row[] {
  const born = (surface: Row): number => Date.parse(surface.startedAt);
  return [...rows].sort((a, b) => {
    if (order === "newest") return born(b) - born(a);
    if (order === "oldest") return born(a) - born(b);
    return elapsedMs(b, nowIso) - elapsedMs(a, nowIso);
  });
}

export function queueDisplayGroups<Row extends QueueSortRow>(rows: readonly Row[], sort: QueueSortKey, nowIso: string, order: QueueOrder = "newest"): readonly { key: QueueBandKey | null; label: string; rows: readonly Row[] }[] {
  if (sort !== "attention") return [{ key: null, label: "", rows: sortQueueBand(rows, sort, nowIso) }];
  return BAND_ORDER.map(key => ({ key, label: BAND_LABEL[key], rows: sortQueueBand(rows.filter(row => bandOf(dsStatusOf(row.status)) === key), order, nowIso) }));
}
