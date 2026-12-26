import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import { dsStatusOf, type ProposedStatus } from "../shared/status/status-model.js";
import { BAND_ORDER, rowBand, type QueueBandKey, type QueueSortRow } from "./queue-bands-model.js";
import { groupQueueAttempts } from "./queue-items-model.js";
import type { QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";

type PresentSession = Extract<QueueSurfaceWire["session"], { state: "present" }>;
type Presentation = NonNullable<PresentSession["presentation"]>;
type BatchEnd = QueueSurfaceWire["endedAt"];

export interface QueueBatch extends QueueSortRow {
  readonly kind: "batch";
  readonly needsSaveAnswer: boolean;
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

function assertConsistentRows(rows: readonly QueueSurfaceWire[], first: QueueSurfaceWire, head: PresentSession, presentation: Presentation): void {
  const attempts = new Set<string>();
  for (const row of rows) {
    const session = row.session;
    if (session.state !== "present" || session.presentation === undefined) throw new Error("batch member lacks item identity");
    const shown = session.presentation;
    if (row.workflowId !== first.workflowId || shown.version !== presentation.version || shown.layout !== presentation.layout
      || shown.groupInQueue !== presentation.groupInQueue || shown.startedAt !== presentation.startedAt
      || JSON.stringify(session.origin) !== JSON.stringify(head.origin)) throw new Error("batch members disagree about their presentation");
    const attempt = JSON.stringify([row.itemId, row.attempt]);
    if (attempts.has(attempt)) throw new Error("batch has duplicate item attempt");
    attempts.add(attempt);
  }
}

function buildBatch(id: string, rows: readonly QueueSurfaceWire[]): QueueBatch {
  const first = rows[0];
  if (first === undefined || first.session.state !== "present" || first.session.presentation === undefined) throw new Error("batch has no presentation");
  const presentation = first.session.presentation;
  assertConsistentRows(rows, first, first.session, presentation);
  const items = groupQueueAttempts(rows).map(item => ({ ...item,
    representative: item.attempts.reduce((current, attempt) => attempt.attempt > current.attempt ? attempt : current, item.representative),
  }));
  const members = items.map(item => item.representative);
  const latestIds = new Set(members.map(row => row.runId));
  const history = rows.filter(row => !latestIds.has(row.runId));
  const band = BAND_ORDER.find(key => members.some(row => rowBand(row) === key));
  if (band === undefined) throw new Error("batch has no queue band");
  const leading = members.filter(row => rowBand(row) === band);
  const paused = band === "queued" ? leading.find(row => row.pauseControl?.state === "paused") : undefined;
  const status = leading.map(row => row.status).sort((a, b) => SORT_STATUS_RANK[dsStatusOf(a)] - SORT_STATUS_RANK[dsStatusOf(b)])[0];
  if (status === undefined) throw new Error("batch has no status");
  const over = members.every(row => isTerminalQueueStatus(row.status));
  const absentEnd = { state: "absent" as const, reason: over
    ? "A person's recorded end time is unavailable." : "People on this day are still in progress." };
  const endedAt = over && members.every(row => row.endedAt.state === "present")
    ? members.reduce<BatchEnd>((latest, row) => row.endedAt.state === "present"
      && (latest.state === "absent" || Date.parse(row.endedAt.value) > Date.parse(latest.value)) ? row.endedAt : latest, absentEnd)
    : absentEnd;
  return { kind: "batch", key: `batch:${id}`, id, ...presentation, workflowId: first.workflowId, origin: first.session.origin,
    representative: first, items, members, history, band, status, endedAt, needsSaveAnswer: rows.some(row => row.needsSaveAnswer),
    ...(paused === undefined ? {} : { pauseControl: paused.pauseControl }) };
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
