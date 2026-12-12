import { isQueueMember, isQueueTopLevel } from "../../../models/dashboard/queue-parent.js";
import { NEEDS_YOU_STATUSES } from "../shared/status/status-model.js";
import type { QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";

type QueueStatusFilter = QueueSurfaceWire["status"] | "needsYou" | "all";

export function queueItemKey(surface: QueueSurfaceWire): string {
  const sessionId = surface.session.state === "present" ? surface.session.sessionId : undefined;
  if (surface.workflowUnavailable === true) return JSON.stringify([surface.workflowId, surface.itemId, sessionId ?? surface.runId]);
  return JSON.stringify([surface.workflowId, surface.itemId, surface.session.state === "present" && surface.session.itemScope === "session" ? sessionId : undefined]);
}

export function lookupBatchId(surface: QueueSurfaceWire): string | undefined {
  return surface.workflowUnavailable !== true && surface.session.state === "present" && surface.session.presentation?.layout === "batch"
    ? surface.session.sessionId : undefined;
}

function compareChronologically(left: QueueSurfaceWire, right: QueueSurfaceWire): number {
  const byStart = Date.parse(left.startedAt) - Date.parse(right.startedAt);
  if (byStart !== 0) return byStart;
  if (left.runId < right.runId) return -1;
  return left.runId > right.runId ? 1 : 0;
}

function buildGroup(key: string, unsorted: readonly QueueSurfaceWire[]): QueueItemGroup {
  const backendAttempts = new Set<number>();
  for (const surface of unsorted) {
    if (!Number.isFinite(Date.parse(surface.startedAt))) throw new Error(`queue run has no valid start time: ${surface.runId}`);
    if (backendAttempts.has(surface.attempt)) throw new Error(`queue item has duplicate attempt: ${key}`);
    backendAttempts.add(surface.attempt);
  }
  const chronological = [...unsorted].sort(compareChronologically);
  const dayNumberByRunId = new Map(chronological.map((surface, index) => [String(surface.runId), index + 1]));
  const attempts = chronological.toReversed();
  const representative = attempts[0];
  if (representative === undefined) throw new Error(`queue item has no attempts: ${key}`);
  return { key, attempts, representative, dayNumberByRunId };
}

export function groupQueueAttempts(surfaces: readonly QueueSurfaceWire[]): readonly QueueItemGroup[] {
  const groups = new Map<string, QueueSurfaceWire[]>();
  for (const surface of surfaces) {
    const key = queueItemKey(surface);
    const attempts = groups.get(key);
    if (attempts === undefined) groups.set(key, [surface]);
    else attempts.push(surface);
  }
  return [...groups].map(([key, unsorted]) => buildGroup(key, unsorted));
}

function addBatchMates(surfaces: readonly QueueSurfaceWire[], includedItems: Set<string>): void {
  const batches = new Set(surfaces.filter(surface => includedItems.has(queueItemKey(surface)))
    .map(lookupBatchId).filter(id => id !== undefined));
  for (const surface of surfaces) {
    const batchId = lookupBatchId(surface);
    if (batchId !== undefined && batches.has(batchId)) includedItems.add(queueItemKey(surface));
  }
}

function addChildren(surfaces: readonly QueueSurfaceWire[], includedItems: Set<string>): boolean {
  let changed = false;
  const includedParents = new Set(surfaces
    .filter((surface) => includedItems.has(queueItemKey(surface)) && surface.surfaceKind === "operation")
    .map((surface) => String(surface.runId)));
  for (const surface of surfaces) {
    if (surface.parent === null || !includedParents.has(String(surface.parent.runId))) continue;
    const key = queueItemKey(surface);
    if (includedItems.has(key)) continue;
    includedItems.add(key);
    changed = true;
  }
  return changed;
}

function addParents(surfaces: readonly QueueSurfaceWire[], includedItems: Set<string>): boolean {
  let changed = false;
  for (const surface of surfaces) {
    if (!includedItems.has(queueItemKey(surface)) || !isQueueMember(surface)) continue;
    const parent = surfaces.find(candidate => candidate.runId === surface.parent?.runId);
    if (parent === undefined || includedItems.has(queueItemKey(parent))) continue;
    includedItems.add(queueItemKey(parent));
    changed = true;
  }
  return changed;
}

export function filterQueueSurfaces(
  surfaces: readonly QueueSurfaceWire[],
  filter: QueueStatusFilter | readonly QueueStatusFilter[],
): readonly QueueSurfaceWire[] {
  const filters = typeof filter === "string" ? [filter] : filter;
  if (filters.length === 0 || filters.includes("all")) return surfaces;
  const matches = (surface: QueueSurfaceWire): boolean => filters.some(value => value === "needsYou"
    ? NEEDS_YOU_STATUSES.includes(surface.status)
    : surface.status === value);
  const includedItems = new Set(
    groupQueueAttempts(surfaces.filter(matches)).map((group) => group.key),
  );
  addBatchMates(surfaces, includedItems);
  let changed = true;
  while (changed) {
    const grew = addChildren(surfaces, includedItems);
    changed = addParents(surfaces, includedItems) || grew;
  }
  return surfaces.filter((surface) => includedItems.has(queueItemKey(surface)));
}

export function toggleCheckedByYou(previous: ReadonlySet<string>, runId: string): ReadonlySet<string> {
  const next = new Set(previous);
  if (next.has(runId)) next.delete(runId);
  else next.add(runId);
  return next;
}

export function checkedByYouCount(members: readonly QueueSurfaceWire[], checkedIds: ReadonlySet<string>): number {
  return members.filter((member) => checkedIds.has(String(member.runId))).length;
}

export function partition(surfaces: readonly QueueSurfaceWire[]): {
  top: QueueSurfaceWire[];
  membersOf: Map<string, QueueSurfaceWire[]>;
} {
  const byRunId = new Map<string, QueueSurfaceWire>();
  for (const surface of surfaces) {
    if (isQueueMember(surface)) byRunId.set(surface.runId, surface);
  }
  const membersOf = new Map<string, QueueSurfaceWire[]>();
  for (const surface of surfaces) {
    if (surface.surfaceKind !== "operation") continue;
    const members: QueueSurfaceWire[] = [];
    for (const runId of surface.memberRunIds) {
      const member = byRunId.get(runId);
      if (member === undefined) continue;
      if (member.parent?.runId !== surface.runId) throw new Error("queue-member-parent-mismatch");
      members.push(member);
    }
    membersOf.set(surface.runId, members);
  }
  const top = surfaces.filter(isQueueTopLevel);
  return { top, membersOf };
}

export function queueScopeWorkflow(selected: QueueSurfaceWire, surfaces: readonly QueueSurfaceWire[]): string {
  const rows = new Map(surfaces.map(row => [row.runId, row]));
  const visited = new Set<string>();
  let current = selected;
  while (current.parent !== null && current.parent.visibility !== "linked") {
    if (visited.has(current.runId)) throw new Error("queue-parent-cycle");
    visited.add(current.runId);
    const parent = rows.get(current.parent.runId);
    if (parent === undefined) return current.parent.filing?.rootWorkflowId ?? current.parent.workflowId;
    current = parent;
  }
  return current.workflowId;
}
