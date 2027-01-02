import type { QueueRecordMember } from "../../../models/dashboard/projection.js";
import { dsStatusOf } from "../shared/status/status-model.js";
import { queueItemLayout, type QueueBatch } from "./queue-batches-model.js";
import type { QueueGrouping } from "./queue-grouping-model.js";
import { bandOf, type QueueOrder, type QueueSortKey } from "./queue-bands-model.js";
import { partition } from "./queue-items-model.js";
import { queueBands } from "./queue-lines-model.js";
import { memberLineStatus, queueMemberLines } from "./queue-members-model.js";
import type { QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";

type QueueKeyboardEntry = Readonly<{ key: string; status: QueueSurfaceWire["status"] } & (
  { kind: "run"; runId: string } | { kind: "record"; member: QueueRecordMember; needsSaveAnswer?: boolean })>;

type QueuePlacing = Readonly<{ order?: QueueOrder; group?: QueueGrouping }>;
type MembersOf = ReadonlyMap<string, readonly QueueSurfaceWire[]>;

function attemptEntries(item: QueueItemGroup): QueueKeyboardEntry[] {
  return item.attempts.toReversed().map(attempt => ({ kind: "run" as const, key: String(attempt.runId),
    runId: String(attempt.runId), status: attempt.needsSaveAnswer ? "blocked" : item.representative.status }));
}

function runEntries(surface: QueueSurfaceWire, item: QueueItemGroup, membersOf: MembersOf): QueueKeyboardEntry[] {
  const own = attemptEntries(item);
  if (surface.surfaceKind !== "operation") return own;
  return [...own, ...queueMemberLines(surface, membersOf.get(surface.runId) ?? [], membersOf).flatMap((line): QueueKeyboardEntry[] =>
    line.kind === "run" ? attemptEntries(line.item)
      : [{ kind: "record", key: line.key, member: line.member, needsSaveAnswer: line.needsSaveAnswer, status: memberLineStatus(line) }])];
}

function displayEntries(surface: QueueSurfaceWire | QueueBatch, itemByRunId: ReadonlyMap<string, QueueItemGroup>, membersOf: MembersOf): QueueKeyboardEntry[] {
  if ("kind" in surface) return queueMemberLines(surface, []).flatMap(line => line.kind === "run" ? runEntries(line.item.representative, line.item, membersOf) : []);
  const item = itemByRunId.get(String(surface.runId));
  if (item === undefined) throw new Error(`queue keyboard order lost item ${String(surface.itemId)}`);
  return runEntries(surface, item, membersOf);
}

export function queueKeyboardEntries(
  surfaces: readonly QueueSurfaceWire[], sort: QueueSortKey = "attention", nowIso: string = new Date(0).toISOString(), placing: QueuePlacing = {},
): readonly QueueKeyboardEntry[] {
  const { top, membersOf } = partition(surfaces);
  const { displayTop, itemByRunId } = queueItemLayout(top);
  return queueBands(displayTop, membersOf, { sort, ...placing, nowIso })
    .flatMap(group => group.rows.flatMap(surface => displayEntries(surface, itemByRunId, membersOf)));
}

export function visibleQueueKeys(surfaces: readonly QueueSurfaceWire[], sort: QueueSortKey = "attention", nowIso: string = new Date(0).toISOString(), placing: QueuePlacing = {}): readonly string[] {
  return queueKeyboardEntries(surfaces, sort, nowIso, placing).map(entry => entry.key);
}

export function attentionQueueKeys(surfaces: readonly QueueSurfaceWire[], sort: QueueSortKey = "attention", nowIso: string = new Date(0).toISOString(), placing: QueuePlacing = {}): readonly string[] {
  return queueKeyboardEntries(surfaces, sort, nowIso, placing).filter(entry => ["attention", "failed"].includes(bandOf(dsStatusOf(entry.status)))).map(entry => entry.key);
}
