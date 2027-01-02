import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import { isQueueMember, isQueueTopLevel } from "../../../models/dashboard/queue-parent.js";
import type { OperationSurfaceWire, QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";

export function queueItemKey(surface: QueueSurfaceWire): string {
  const sessionId = surface.session.state === "present" ? surface.session.sessionId : undefined;
  if (surface.workflowUnavailable === true) return JSON.stringify([surface.workflowId, surface.itemId, sessionId ?? surface.runId]);
  return JSON.stringify([surface.workflowId, surface.itemId, surface.session.state === "present" && surface.session.itemScope === "session" ? sessionId : undefined]);
}

export function lookupBatchId(surface: QueueSurfaceWire): string | undefined {
  return surface.workflowUnavailable !== true && surface.session.state === "present" && surface.session.presentation?.layout === "batch"
    ? surface.session.sessionId : undefined;
}

function buildGroup(key: string, unsorted: readonly QueueSurfaceWire[]): QueueItemGroup {
  const backendAttempts = new Set<number>();
  for (const surface of unsorted) {
    if (!Number.isFinite(Date.parse(surface.startedAt))) throw new Error(`queue run has no valid start time: ${surface.runId}`);
    if (backendAttempts.has(surface.attempt)) throw new Error(`queue item has duplicate attempt: ${key}`);
    backendAttempts.add(surface.attempt);
  }
  const chronological = [...unsorted].sort((left, right) =>
    Date.parse(left.startedAt) - Date.parse(right.startedAt) || (left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0));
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

export function expandsMembers(member: QueueSurfaceWire): member is OperationSurfaceWire {
  return member.surfaceKind === "operation" && (member.memberRunIds.length > 0 || (member.recordMembers?.members.length ?? 0) > 0);
}

type MissingAttempts = { count: number; terminal: number; failed: number };

export function memberAttempts(surface: OperationSurfaceWire, members: readonly QueueSurfaceWire[]) {
  const covered = new Set(surface.recordMembers?.runIds);
  const expected = new Set(surface.memberRunIds.filter(id => !covered.has(id)));
  const loaded = members.filter(member => member.parent?.runId === surface.runId && expected.has(member.runId));
  return { items: groupQueueAttempts(loaded), loaded, total: expected.size };
}

export function hasMissingFailure(surface: OperationSurfaceWire, members: readonly QueueSurfaceWire[]): boolean {
  if (!surface.memberRollup.failed) return false;
  const { loaded, total } = memberAttempts(surface, members);
  const covered = surface.memberRollup.total - total;
  return loaded.length < total && surface.memberRollup.failed > covered + loaded.filter(run => run.status === "failed").length;
}

export function missingAttempts(surface: OperationSurfaceWire, members: readonly QueueSurfaceWire[],
  membersOf?: ReadonlyMap<string, readonly QueueSurfaceWire[]>): MissingAttempts | undefined {
  const { items, loaded, total } = memberAttempts(surface, members);
  const gaps = { count: 0, terminal: 0, failed: 0 };
  for (const { representative } of items) {
    if (!expandsMembers(representative)) continue;
    const nested = missingAttempts(representative, membersOf?.get(representative.runId) ?? [], membersOf);
    if (nested === undefined) continue;
    gaps.count += nested.count;
    gaps.terminal += nested.terminal;
    gaps.failed += nested.failed;
  }
  if (loaded.length < total) {
    const ended = loaded.filter(run => isTerminalQueueStatus(run.status)).length;
    const covered = surface.memberRollup.total - total;
    gaps.count += total - loaded.length;
    gaps.terminal += Math.max(0, Math.min(total - loaded.length, surface.memberRollup.terminal - covered - ended));
    const failed = items.filter(item => item.representative.status === "failed").length;
    gaps.failed += Math.max(0, surface.memberRollup.failed - failed);
  }
  return gaps.count === 0 ? undefined : gaps;
}

export function memberAttempt(item: QueueItemGroup, selectedRunId?: string): QueueSurfaceWire {
  return item.attempts.find(attempt => attempt.runId === selectedRunId)
    ?? item.attempts.find(attempt => attempt.needsSaveAnswer) ?? item.representative;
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
