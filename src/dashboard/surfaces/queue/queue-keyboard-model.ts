import type { QueueRecordMember } from "../../../models/dashboard/projection.js";
import { dsStatusOf } from "../shared/status/status-model.js";
import { queueItemLayout, type QueueBatch } from "./queue-batches-model.js";
import { bandOf, queueDisplayGroups, type QueueOrder, type QueueSortKey } from "./queue-bands-model.js";
import { partition } from "./queue-items-model.js";
import { queueMemberLines, type QueueMemberLine } from "./queue-members-model.js";
import type { QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";

type QueueKeyboardEntry = Readonly<{ key: string; status: QueueSurfaceWire["status"] } & (
  { kind: "run"; runId: string } | { kind: "record"; member: QueueRecordMember })>;

type MembersOf = ReadonlyMap<string, readonly QueueSurfaceWire[]>;

function appendLine(entries: QueueKeyboardEntry[], line: QueueMemberLine, membersOf: MembersOf): void {
  if (line.kind === "run") appendRun(entries, line.item.representative, line.item, membersOf);
  else entries.push({ kind: "record", key: line.key, member: line.member, status: line.member.status });
}

function appendRun(entries: QueueKeyboardEntry[], surface: QueueSurfaceWire, item: QueueItemGroup, membersOf: MembersOf): void {
  entries.push(...item.attempts.toReversed().map(attempt => ({ kind: "run" as const, key: String(attempt.runId),
    runId: String(attempt.runId), status: item.representative.status })));
  if (surface.surfaceKind !== "operation") return;
  for (const line of queueMemberLines(surface, membersOf.get(surface.runId) ?? [], membersOf)) appendLine(entries, line, membersOf);
}

function appendDisplayRow(
  entries: QueueKeyboardEntry[],
  surface: QueueSurfaceWire | QueueBatch,
  itemByRunId: ReadonlyMap<string, QueueItemGroup>,
  membersOf: MembersOf,
): void {
  if ("kind" in surface) {
    for (const line of queueMemberLines(surface, [])) if (line.kind === "run") appendRun(entries, line.item.representative, line.item, membersOf);
    return;
  }
  const item = itemByRunId.get(String(surface.runId));
  if (item === undefined) throw new Error(`queue keyboard order lost item ${String(surface.itemId)}`);
  appendRun(entries, surface, item, membersOf);
}

export function queueKeyboardEntries(
  surfaces: readonly QueueSurfaceWire[], sort: QueueSortKey = "attention", nowIso: string = new Date(0).toISOString(), order: QueueOrder = "newest",
): readonly QueueKeyboardEntry[] {
  const { top, membersOf } = partition(surfaces);
  const { displayTop, itemByRunId } = queueItemLayout(top);
  const entries: QueueKeyboardEntry[] = [];
  for (const group of queueDisplayGroups(displayTop, sort, nowIso, order)) {
    for (const surface of group.rows) appendDisplayRow(entries, surface, itemByRunId, membersOf);
  }
  return entries;
}

export function visibleQueueKeys(surfaces: readonly QueueSurfaceWire[], sort: QueueSortKey = "attention", nowIso: string = new Date(0).toISOString(), order: QueueOrder = "newest"): readonly string[] {
  return queueKeyboardEntries(surfaces, sort, nowIso, order).map(entry => entry.key);
}

export function attentionQueueKeys(surfaces: readonly QueueSurfaceWire[], sort: QueueSortKey = "attention", nowIso: string = new Date(0).toISOString(), order: QueueOrder = "newest"): readonly string[] {
  return queueKeyboardEntries(surfaces, sort, nowIso, order).filter(entry => bandOf(dsStatusOf(entry.status)) === "attention").map(entry => entry.key);
}
