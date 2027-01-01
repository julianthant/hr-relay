import { dsStatusOf, type ProposedStatus } from "../shared/status/status-model.js";
import type { QueueSurfaceWire } from "./queue-model.js";

export type QueueSortKey = "attention" | "newest" | "oldest" | "longest";
export type QueueOrder = Exclude<QueueSortKey, "attention">;
export type QueueBandKey = "attention" | "active" | "queued" | "failed" | "finished" | "cancelled";
export type QueueSortRow = Pick<QueueSurfaceWire, "status" | "startedAt" | "endedAt"> & Partial<Pick<QueueSurfaceWire, "pauseControl">>
  & Readonly<{ band?: QueueBandKey }>;

export const QUEUE_SORTS: readonly { key: QueueSortKey; label: string; note: string }[] = [
  { key: "attention", label: "Attention first", note: "Needs-you runs stay on top." },
  { key: "newest", label: "Newest first", note: "Most recently started first." },
  { key: "oldest", label: "Oldest first", note: "Earliest started first." },
  { key: "longest", label: "Longest running", note: "Longest duration first." },
];

export const BAND_LABEL: Record<QueueBandKey, string> = {
  attention: "Needs you",
  active: "Running",
  queued: "Waiting to run",
  failed: "Failed",
  finished: "Done",
  cancelled: "Cancelled",
};

export const BAND_ORDER: QueueBandKey[] = ["attention", "active", "queued", "failed", "finished", "cancelled"];

export function bandOf(status: ProposedStatus): QueueBandKey {
  if (status === "waiting" || status === "parked") return "attention";
  if (status === "running" || status === "cancelling") return "active";
  if (status === "failed" || status === "interrupted") return "failed";
  if (status === "queued" || status === "cancelled") return status;
  return "finished";
}

export type MemberNeed = Readonly<{ count: number; status: "parked" | "waiting" | "failed" | "interrupted" | "running" | "queued"; person?: QueueSurfaceWire; needsSaveAnswer?: boolean }>;

export function rowStatus(row: QueueSortRow, need?: MemberNeed): ProposedStatus {
  const status = dsStatusOf(row.status);
  return need === undefined || status === "parked" ? status : need.status;
}

export function rowBand(row: QueueSortRow, need?: MemberNeed): QueueBandKey {
  if (row.band !== undefined) return row.band;
  const band = bandOf(rowStatus(row, need));
  return band === "active" && row.pauseControl?.state === "paused" ? "queued" : band;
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

export type QueueHeadingKey = QueueBandKey | `value:${string}` | "mixed" | "absent" | null;
type DisplayGroup<Row> = { key: QueueHeadingKey; label: string; rows: readonly Row[] };

const PLAIN_BAND_ORDER: readonly QueueBandKey[] = ["active", "queued", "attention", "failed", "finished", "cancelled"];

export function statusGroups<Row extends QueueSortRow>(
  rows: readonly Row[], { sort, order, nowIso }: Readonly<{ sort: QueueSortKey; order: QueueOrder; nowIso: string }>, placeOf: (row: Row) => QueueBandKey,
): readonly DisplayGroup<Row>[] {
  return sort === "attention" ? placedGroups(BAND_ORDER, rows, { order, nowIso }, placeOf) : placedGroups(PLAIN_BAND_ORDER, rows, { order: sort, nowIso }, placeOf);
}

function placedGroups<Row extends QueueSortRow>(
  bands: readonly QueueBandKey[], rows: readonly Row[], { order, nowIso }: Readonly<{ order: QueueOrder; nowIso: string }>, placeOf: (row: Row) => QueueBandKey,
): readonly DisplayGroup<Row>[] {
  return bands.map(key => ({ key, label: BAND_LABEL[key], rows: sortQueueBand(rows.filter(row => placeOf(row) === key), order, nowIso) }));
}
