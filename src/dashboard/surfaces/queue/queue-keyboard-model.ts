import type { QueueRecordMember } from "../../../models/dashboard/projection.js";
import { NEEDS_YOU_STATUSES } from "../shared/status/status-model.js";
import { queueItemLayout, type QueueBatch } from "./queue-batches-model.js";
import type { QueueGrouping } from "./queue-grouping-model.js";
import type { QueueOrder, QueueSortKey } from "./queue-bands-model.js";
import { partition } from "./queue-items-model.js";
import { queueBands } from "./queue-lines-model.js";
import { memberTarget } from "./queue-members-fold-model.js";
import { memberLineStatus, queueMemberLines } from "./queue-members-model.js";
import type { QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";

type QueueKeyboardEntry = Readonly<{ key: string; attention: boolean } & (
  { kind: "run"; runId: string } | { kind: "record"; member: QueueRecordMember })>;

type QueuePlacing = Readonly<{ order?: QueueOrder; group?: QueueGrouping }>;
type MembersOf = ReadonlyMap<string, readonly QueueSurfaceWire[]>;

function runEntries(surface: QueueSurfaceWire, item: QueueItemGroup, membersOf: MembersOf): QueueKeyboardEntry[] {
  const own = item.attempts.toReversed().map(attempt => ({ kind: "run" as const, key: String(attempt.runId),
    runId: String(attempt.runId), attention: attempt.needsSaveAnswer || NEEDS_YOU_STATUSES.includes(item.representative.status) }));
  if (surface.surfaceKind !== "operation") return own;
  return [...own, ...queueMemberLines(surface, membersOf.get(surface.runId) ?? [], membersOf).flatMap((line): QueueKeyboardEntry[] =>
    line.kind === "run" ? runEntries(line.item.representative, line.item, membersOf)
      : [{ kind: "record", key: line.key, member: memberTarget(line.member, line.needsSaveAnswer), attention: NEEDS_YOU_STATUSES.includes(memberLineStatus(line)) }])];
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

export function queueKeyboardOrder(...args: Parameters<typeof queueKeyboardEntries>) {
  const ordered = queueKeyboardEntries(...args);
  return {
    entries: new Map(ordered.map(entry => [entry.key, entry])),
    visibleKeys: ordered.map(entry => entry.key),
    attentionKeys: ordered.filter(entry => entry.attention).map(entry => entry.key),
  };
}

export function visibleQueueKeys(...args: Parameters<typeof queueKeyboardEntries>): readonly string[] {
  return queueKeyboardOrder(...args).visibleKeys;
}

export function attentionQueueKeys(...args: Parameters<typeof queueKeyboardEntries>): readonly string[] {
  return queueKeyboardOrder(...args).attentionKeys;
}
