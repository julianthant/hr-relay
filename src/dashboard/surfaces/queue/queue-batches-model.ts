import { dsStatusOf, type ProposedStatus } from "../shared/status/status-model.js";
import { BAND_ORDER, bandOf, type QueueBandKey, type QueueSortRow } from "./queue-bands-model.js";
import { groupQueueAttempts } from "./queue-items-model.js";
import type { QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";

type PresentSession = Extract<QueueSurfaceWire["session"], { state: "present" }>;
type Presentation = NonNullable<PresentSession["presentation"]>;
type BatchEnd = QueueSurfaceWire["endedAt"];
type BatchHead = { workflowId: QueueSurfaceWire["workflowId"]; origin: PresentSession["origin"]; presentation: Presentation };

export interface QueueBatch extends QueueSortRow {
  readonly kind: "batch";
  readonly key: string;
  readonly id: string;
  readonly version: number;
  readonly groupInQueue: boolean;
  readonly layout: "items" | "batch";
  readonly workflowId: QueueSurfaceWire["workflowId"];
  readonly origin: PresentSession["origin"];
  readonly representative: QueueSurfaceWire;
  readonly items: readonly QueueItemGroup[];
  readonly members: readonly QueueSurfaceWire[];
  readonly history: readonly QueueSurfaceWire[];
  readonly band: QueueBandKey;
}

const SORT_STATUS_RANK: Record<ProposedStatus, number> = {
  waiting: 0,
  failed: 1,
  interrupted: 1,
  parked: 2,
  running: 3,
  cancelling: 3,
  queued: 4,
  doneWarnings: 5,
  verifiedDone: 6,
  cancelled: 7,
};

function sessionRows(rows: readonly QueueSurfaceWire[]): Map<string, QueueSurfaceWire[]> {
  const groups = new Map<string, QueueSurfaceWire[]>();
  for (const row of rows) {
    if (row.parent !== null || row.surfaceKind === "operation" || row.session.state !== "present" || row.session.presentation === undefined) continue;
    const members = groups.get(row.session.sessionId) ?? [];
    members.push(row);
    groups.set(row.session.sessionId, members);
  }
  return groups;
}

function disagrees(row: QueueSurfaceWire, session: PresentSession, presentation: Presentation, head: BatchHead): boolean {
  return row.workflowId !== head.workflowId || presentation.version !== head.presentation.version || presentation.layout !== head.presentation.layout || presentation.groupInQueue !== head.presentation.groupInQueue || presentation.startedAt !== head.presentation.startedAt
    || JSON.stringify(session.origin) !== JSON.stringify(head.origin);
}

function assertConsistentRows(rows: readonly QueueSurfaceWire[], head: BatchHead): void {
  const attempts = new Set<string>();
  for (const row of rows) {
    const session = row.session;
    if (session.state !== "present" || session.presentation === undefined) throw new Error("batch member lacks item identity");
    if (disagrees(row, session, session.presentation, head)) throw new Error("batch members disagree about their presentation");
    const attempt = JSON.stringify([row.itemId, row.attempt]);
    if (attempts.has(attempt)) throw new Error("batch has duplicate item attempt");
    attempts.add(attempt);
  }
}

function latestEnd(latest: BatchEnd, row: QueueSurfaceWire): BatchEnd {
  return row.endedAt.state === "present"
    && (latest.state === "absent" || Date.parse(row.endedAt.value) > Date.parse(latest.value)) ? row.endedAt : latest;
}

function batchEndedAt(members: readonly QueueSurfaceWire[], band: QueueBandKey): BatchEnd {
  const absentEnd = { state: "absent" as const, reason: band === "finished"
    ? "A person's recorded end time is unavailable." : "People on this day are still in progress." };
  if (band !== "finished" || !members.every(row => row.endedAt.state === "present")) return absentEnd;
  return members.reduce<BatchEnd>(latestEnd, absentEnd);
}

function leadStatus(members: readonly QueueSurfaceWire[], band: QueueBandKey): QueueSurfaceWire["status"] {
  const statuses = members.filter(row => bandOf(dsStatusOf(row.status)) === band).map(row => row.status);
  const status = [...statuses].sort((a, b) => SORT_STATUS_RANK[dsStatusOf(a)] - SORT_STATUS_RANK[dsStatusOf(b)])[0];
  if (status === undefined) throw new Error("batch has no status");
  return status;
}

function buildBatch(id: string, rows: readonly QueueSurfaceWire[]): QueueBatch {
  const first = rows[0];
  if (first === undefined || first.session.state !== "present" || first.session.presentation === undefined) throw new Error("batch has no presentation");
  const presentation = first.session.presentation;
  assertConsistentRows(rows, { workflowId: first.workflowId, origin: first.session.origin, presentation });
  const items = groupQueueAttempts(rows).map(item => ({ ...item,
    representative: item.attempts.reduce((current, attempt) => attempt.attempt > current.attempt ? attempt : current, item.representative),
  }));
  const members = items.map(item => item.representative);
  const latestIds = new Set(members.map(row => row.runId));
  const history = rows.filter(row => !latestIds.has(row.runId));
  const band = BAND_ORDER.find(key => members.some(row => bandOf(dsStatusOf(row.status)) === key));
  if (band === undefined) throw new Error("batch has no queue band");
  const status = leadStatus(members, band);
  const endedAt = batchEndedAt(members, band);
  return { kind: "batch", key: `batch:${id}`, id, ...presentation, workflowId: first.workflowId, origin: first.session.origin,
    representative: first, items, members, history, band, status, endedAt };
}

export function queueBatches(rows: readonly QueueSurfaceWire[]): readonly QueueBatch[] {
  return [...sessionRows(rows).entries()].map(([id, sessionMembers]) => buildBatch(id, sessionMembers));
}

export function queueItemLayout(top: readonly QueueSurfaceWire[]) {
  const itemGroups = groupQueueAttempts(top);
  const itemByRunId = new Map(itemGroups.flatMap(group =>
    group.attempts.map(attempt => [String(attempt.runId), group] as const)));
  const batches = queueBatches(top).filter(batch => batch.layout === "batch");
  const batchByRunId = new Map(batches.flatMap(batch => [...batch.members, ...batch.history].map(row => [row.runId, batch] as const)));
  const seen = new Set<string>();
  const displayTop: (QueueSurfaceWire | QueueBatch)[] = [];
  for (const item of itemGroups) {
    const batch = batchByRunId.get(item.representative.runId);
    if (batch === undefined) displayTop.push(item.representative);
    else if (!seen.has(batch.id)) { seen.add(batch.id); displayTop.push(batch); }
  }
  return { displayTop, itemGroups, itemByRunId };
}
