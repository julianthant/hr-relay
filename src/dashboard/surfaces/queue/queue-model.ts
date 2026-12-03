/** The queue's pure half: the band vocabulary and its sort, the row title folds
 * the member ordering, and the visible/attention run-id lists the keyboard */
import { useEffect, useRef, useState } from "react";
import { isQueueMember, isQueueTopLevel } from "../../../models/dashboard/queue-parent.js";
import type { z } from "zod";
import type { QueueSurfaceWireSchema, QueueRecordMember, QueueMemberSelection } from "../../../models/dashboard/projection.js";
import {
  dsStatusOf,
  statusAccessibleName,
  statusText,
  type ProposedStatus,
  NEEDS_YOU_STATUSES,
} from "../shared/status/status-model.js";
import { MEMBER_WELL_LINES } from "./layout-metrics.js";
import { elapsedSecondsBetween } from "../shared/status/format.js";
import { formatDuration } from "../../lib/date-format.js";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { dsClip, dsRadius, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/utils.js";
import { useServedView } from "../../state/served-clock.js";

/** ONE ROW'S ⓘ CONTENT, as a fold rather than as JSX.
 * WHAT THE ⓘ IS FOR, in the operator's own words */
export interface RowInfoFact {
  readonly label: string;
  readonly state: "absent" | "present";
  /** the server's reason for the absence, or the fact's own full value */
  readonly text: string;
}

export function rowInfoFacts(surface: QueueSurfaceWire): readonly RowInfoFact[] {
  const facts: RowInfoFact[] = [];
  const absent = (label: string, text: string): void => {
    facts.push({ label, state: "absent", text });
  };
  if (surface.subtitle.state === "absent") absent("Subtitle", surface.subtitle.reason);
  /** PRESENT — and the ⓘ is now its ONLY home. The subtitle left the row's footer entirely (`surfaces/queue.tsx`).
 * That */
  if (surface.subtitle.state === "present" && surface.subtitle.value !== queueRowTitle(surface)) {
    facts.push({ label: "Subtitle", state: "present", text: surface.subtitle.value });
  }
  if (surface.liveMessage.state === "absent") absent("Live message", surface.liveMessage.reason);
  if (surface.runNumber.state === "absent") absent("Run number", surface.runNumber.reason);
  if (surface.runNumber.state === "present") {
    facts.push({ label: "Run number", state: "present", text: `#${String(surface.runNumber.value)} of this workflow` });
  }
  if (surface.surfaceKind === "operation" && surface.memberPreview.state === "absent") {
    absent("Members", surface.memberPreview.reason);
  }
  return facts;
}

/** Attention groups by status; the other orders sort the entire queue, or each group while Attention first is on. */
export type QueueSortKey = "attention" | "newest" | "oldest" | "longest";
export type QueueOrder = Exclude<QueueSortKey, "attention">;

export const QUEUE_SORTS: readonly { key: QueueSortKey; label: string; note: string }[] = [
  { key: "attention", label: "Attention first", note: "Needs-you runs stay on top." },
  { key: "newest", label: "Newest first", note: "Most recently started first." },
  { key: "oldest", label: "Oldest first", note: "Earliest started first." },
  { key: "longest", label: "Longest running", note: "Longest duration first." },
];

export type QueueSurfaceWire = z.infer<typeof QueueSurfaceWireSchema>;


/** A queued run that already reports what it is doing has begun starting: the row and panel say Starting, not Queued. */
export function isStarting(surface: Pick<QueueSurfaceWire, "status" | "liveMessage" | "surfaceKind" | "pauseControl">): boolean {
  // A paused run is queued with a sentence too, but it is held, not starting.
  return surface.surfaceKind !== "operation" && surface.pauseControl?.state !== "paused" && dsStatusOf(surface.status) === "queued" && surface.liveMessage.state === "present";
}

export const STARTING_LABEL = "Starting";

/** A run held only by the operator's Duo approval; the served `operatorWait` is the sole source, never the live message. */
export const NEEDS_DUO_LABEL = "Needs Duo";
export function isNeedsDuo(surface: Pick<QueueSurfaceWire, "operatorWait">): boolean {
  return surface.operatorWait.state === "present";
}
export const NEEDS_DUO_MEANING = "Relay is waiting for your Duo approval. Approve the sign-in on your phone to continue.";

export type OperationSurfaceWire = Extract<QueueSurfaceWire, { surfaceKind: "operation" }>;

export type PipelineStep = QueueSurfaceWire["pipeline"][number];

export type QueueStatusFilter = QueueSurfaceWire["status"] | "needsYou" | "all";

export interface QueueItemGroup {
  readonly key: string;
  readonly attempts: readonly QueueSurfaceWire[];
  readonly representative: QueueSurfaceWire;
  readonly dayNumberByRunId: ReadonlyMap<string, number>;
}

export function queueItemKey(surface: QueueSurfaceWire): string {
  const sessionId = surface.session.state === "present" ? surface.session.sessionId : undefined;
  // Every retired workflow shares the neutral ID, so a retained row groups only within its own session, or alone.
  if (surface.workflowUnavailable === true) return JSON.stringify([surface.workflowId, surface.itemId, sessionId ?? surface.runId]);
  return JSON.stringify([surface.workflowId, surface.itemId, surface.session.state === "present" && surface.session.itemScope === "session" ? sessionId : undefined]);
}

/** The served layout identifies presentation batches. */
export function lookupBatchId(surface: QueueSurfaceWire): string | undefined {
  return surface.workflowUnavailable !== true && surface.session.state === "present" && surface.session.presentation?.layout === "batch"
    ? surface.session.sessionId : undefined;
}

/** Keep served attempts under their served logical item identity. */
export function groupQueueAttempts(surfaces: readonly QueueSurfaceWire[]): readonly QueueItemGroup[] {
  const groups = new Map<string, QueueSurfaceWire[]>();
  for (const surface of surfaces) {
    const key = queueItemKey(surface);
    const attempts = groups.get(key);
    if (attempts === undefined) groups.set(key, [surface]);
    else attempts.push(surface);
  }

  return [...groups].map(([key, unsorted]) => {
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
  });
}

/** Match a status at item scope, then retain every served attempt for that item. */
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

  const batches = new Set(surfaces.filter(surface => includedItems.has(queueItemKey(surface)))
    .map(lookupBatchId).filter(id => id !== undefined));
  for (const surface of surfaces) {
    const batchId = lookupBatchId(surface);
    if (batchId !== undefined && batches.has(batchId)) includedItems.add(queueItemKey(surface));
  }

  // An included operation retains its served child set. A child that matches
  // on its own remains visible and keeps all of its attempts too.
  let changed = true;
  while (changed) {
    changed = false;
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
    for (const surface of surfaces) {
      if (!includedItems.has(queueItemKey(surface)) || !isQueueMember(surface)) continue;
      const parent = surfaces.find(candidate => candidate.runId === surface.parent?.runId);
      if (parent === undefined || includedItems.has(queueItemKey(parent))) continue;
      includedItems.add(queueItemKey(parent));
      changed = true;
    }
  }

  return surfaces.filter((surface) => includedItems.has(queueItemKey(surface)));
}

/** Triage is browser-local; it must not be mistaken for an authority projection. */
export function toggleCheckedByYou(previous: ReadonlySet<string>, runId: string): ReadonlySet<string> {
  const next = new Set(previous);
  if (next.has(runId)) next.delete(runId);
  else next.add(runId);
  return next;
}

/** Only members present in this view count toward its local tally. A saved id
 * from another operation cannot inflate a group it does not belong to. */
export function checkedByYouCount(members: readonly QueueSurfaceWire[], checkedIds: ReadonlySet<string>): number {
  return members.filter((member) => checkedIds.has(String(member.runId))).length;
}

export function checkedQueueItemCount(items: readonly QueueItemGroup[], checkedIds: ReadonlySet<string>): number {
  return items.filter((item) => item.attempts.some((attempt) => checkedIds.has(String(attempt.runId)))).length;
}

/** Delegated children are waited on, never counted as this row’s members. */
export type LinkedRunWire = QueueSurfaceWire["linkedRuns"][number];

/* ── bands ───────────────────────────────────────────────────────────────── */

export type QueueBandKey = "attention" | "active" | "queued" | "finished";

export const BAND_LABEL: Record<QueueBandKey, string> = {
  attention: "Needs you",
  active: "Active",
  queued: "Queued",
  /** narrowed to `Finished` off today's partition — see `isToday` below */
  finished: "Finished today",
};

/** Bands count drawn rows; only the served status projection reports day totals. */
export function bandOf(status: ProposedStatus): QueueBandKey {
  if (status === "waiting" || status === "parked" || status === "failed") return "attention";
  if (status === "running" || status === "cancelling") return "active";
  if (status === "queued") return "queued";
  return "finished";
}

export const BAND_ORDER: QueueBandKey[] = ["attention", "active", "queued", "finished"];

/** Ranks the statuses of one batch's members, to name the batch's status. */
const SORT_STATUS_RANK: Record<ProposedStatus, number> = {
  waiting: 0,
  failed: 1,
  parked: 2,
  running: 3,
  cancelling: 3,
  queued: 4,
  doneWarnings: 5,
  verifiedDone: 6,
  cancelled: 7,
};

/** Unknown terminal duration sorts by elapsed-to-now; rendering still preserves its unknown end reason. */
type QueueSortRow = Pick<QueueSurfaceWire, "status" | "startedAt" | "endedAt">;

function elapsedMs(surface: QueueSortRow, nowIso: string): number {
  const started = Date.parse(surface.startedAt);
  const ended = surface.endedAt.state === "present" ? Date.parse(surface.endedAt.value) : Date.parse(nowIso);
  return Math.max(0, ended - started);
}

/** Keep operator displayName separate from system title so renamed subjects remain identifiable. */
export function queueRowTitle(surface: QueueSurfaceWire): string {
  return surface.displayName.state === "present" ? surface.displayName.value : surface.title;
}

/** What an in-place rename sends. Empty clears a custom name; an unchanged visible name is not a command. */
export function queueRenameDraft(surface: QueueSurfaceWire, draft: string): string | undefined {
  const trimmed = draft.trim();
  if (trimmed.length === 0) return surface.displayName.state === "present" ? "" : undefined;
  return trimmed === queueRowTitle(surface) ? undefined : trimmed;
}

/** Renamed rows disclose their original subject; unchanged titles need no explanatory tooltip. */
export function queueRowTitleTooltip(surface: QueueSurfaceWire): string | undefined {
  return surface.displayName.state === "present"
    ? `Named by you — subject is ${surface.title}`
    : undefined;
}

/** Share gate-age measurement with its accessible name; missing gate instants never become zero. */
export function queueGateAge(surface: QueueSurfaceWire, nowIso: string): string | undefined {
  return surface.gateOpenedAt.state === "present"
    ? formatDuration(elapsedSecondsBetween(surface.gateOpenedAt.value, nowIso))
    : undefined;
}

export function queuePauseLabel(surface: QueueSurfaceWire): "Paused" | "Pausing" | undefined {
  return surface.pauseControl?.state === "paused" ? "Paused" : surface.pauseControl?.state === "pause-pending" ? "Pausing" : undefined;
}

export function queueRowAccessibleName(surface: QueueSurfaceWire, nowIso: string): string {
  return `${queueRowTitle(surface)} — ${(queuePauseLabel(surface) ?? statusAccessibleName(
    dsStatusOf(surface.status),
    queueGateAge(surface, nowIso),
  )).toLowerCase()}`;
}

/** The row's accessible name, re-read on each served clock tick for the gate age. */
export function useQueueRowName(surface: QueueSurfaceWire, nowIso: string): string {
  return useServedView(nowIso, now => queueRowAccessibleName(surface, now));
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

/** The view and keyboard navigation share the same row order. */
export function queueDisplayGroups<Row extends QueueSortRow>(rows: readonly Row[], sort: QueueSortKey, nowIso: string, order: QueueOrder = "newest"): readonly { key: QueueBandKey | null; label: string; rows: readonly Row[] }[] {
  if (sort !== "attention") return [{ key: null, label: "", rows: sortQueueBand(rows, sort, nowIso) }];
  return BAND_ORDER.map(key => ({ key, label: BAND_LABEL[key], rows: sortQueueBand(rows.filter(row => bandOf(dsStatusOf(row.status)) === key), order, nowIso) }));
}

/* ── the attention transition ────────────────────────────────────────────── */

/** how long the settle lasts — one `move`, then still */
const ATTENTION_ANNOUNCE_MS = 900;

/** Animate only entry into attention states, never mount, timers or ordinary status churn. */
export function useAttentionAnnounce(status: ProposedStatus): boolean {
  const attention = status === "waiting" || status === "failed";
  const previous = useRef<ProposedStatus | null>(null);
  const [announcing, setAnnouncing] = useState(false);

  useEffect(() => {
    const was = previous.current;
    previous.current = status;
    // First sight of a row is not a transition. Mounting into an attention
    // status is how EVERY row on a busy panel would announce itself on paint.
    if (was === null || was === status) return;
    if (!attention) {
      setAnnouncing(false);
      return;
    }
    setAnnouncing(true);
    const timer = window.setTimeout(() => setAnnouncing(false), ATTENTION_ANNOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [attention, status]);

  return announcing;
}

/* ── the member well ─────────────────────────────────────────────────────── */

/* the two well shapes live in `layout-metrics.ts` — see the note there */

/** A dedicated roster view accompanies every member set that can expand. */
export function canViewAllMembers(memberCount: number): boolean {
  return memberCount > MEMBER_WELL_LINES;
}

/** Attention-sort members while preserving served order within each tier. */
const MEMBER_TIER: Record<ProposedStatus, number> = {
  failed: 0,
  waiting: 1,
  doneWarnings: 2,
  parked: 2,
  running: 3,
  cancelling: 3,
  queued: 4,
  cancelled: 5,
  verifiedDone: 6,
};

export function orderMembers(members: readonly QueueSurfaceWire[]): QueueSurfaceWire[] {
  return [...members]
    .map((surface, index) => ({ surface, index }))
    .sort((a, b) => {
      const tier = MEMBER_TIER[dsStatusOf(a.surface.status)] - MEMBER_TIER[dsStatusOf(b.surface.status)];
      return tier !== 0 ? tier : a.index - b.index;
    })
    .map(({ surface }) => surface);
}

export function queueMemberSelection(member: QueueRecordMember): QueueMemberSelection {
  if (member.kind === "record") return { kind: member.kind, record: member.record };
  if (member.kind === "reading") return { kind: member.kind, ownerRunId: member.ownerRunId };
  return { kind: member.kind, ownerRunId: member.ownerRunId, sourcePage: member.sourcePage };
}

export function queueMemberKey(selection: QueueMemberSelection): string {
  if (selection.kind === "record") return JSON.stringify([selection.kind, selection.record.runId, selection.record.recordId]);
  if (selection.kind === "reading") return JSON.stringify([selection.kind, selection.ownerRunId]);
  return JSON.stringify([selection.kind, selection.ownerRunId, selection.sourcePage]);
}

export type QueueMemberLine = Readonly<{ kind: "run"; key: string; item: QueueItemGroup }>
  | Readonly<{ kind: "record"; key: string; member: QueueRecordMember }>;

export function queueMemberLines(surface: OperationSurfaceWire | QueueBatch, members: readonly QueueSurfaceWire[]): readonly QueueMemberLine[] {
  if ("kind" in surface) return surface.items.map(item => ({ kind: "run" as const, key: item.key, item }))
    .sort((a, b) => MEMBER_TIER[dsStatusOf(a.item.representative.status)] - MEMBER_TIER[dsStatusOf(b.item.representative.status)]);
  const covered = new Set(surface.recordMembers?.runIds ?? []);
  const runs: QueueMemberLine[] = groupQueueAttempts(members.filter(member => !covered.has(member.runId)))
    .map(item => ({ kind: "run", key: item.key, item }));
  const records: QueueMemberLine[] = (surface.recordMembers?.members ?? [])
    .map(member => ({ kind: "record", key: queueMemberKey(queueMemberSelection(member)), member }));
  const status = (line: QueueMemberLine) => line.kind === "run" ? line.item.representative.status : line.member.status;
  return [...runs, ...records].sort((a, b) => MEMBER_TIER[dsStatusOf(status(a))] - MEMBER_TIER[dsStatusOf(status(b))]);
}

/** A failed card's chip repeats the served plain sentence; the receipt's first warning carries task names and codes. */
export function queueWarningTitle(surface: QueueSurfaceWire): string | undefined {
  if (surface.warnings.state !== "present") return undefined;
  return dsStatusOf(surface.status) === "failed" && surface.liveMessage.state === "present" ? surface.liveMessage.value : surface.warnings.first;
}

/** Assistive name of a member row: "<name>, <workflow>, <status>". */
export function queueMemberAccessibleName(name: string, workflow: string, status: string): string {
  return `${name}, ${workflow}, ${status.toLowerCase()}`;
}

export function queueMemberPresentation(line: QueueMemberLine, selectedRunId?: string, workflowLabel = "") {
  if (line.kind === "record") return { key: line.key, title: line.member.title, status: line.member.status,
    statusLabel: line.member.statusLabel, statusAccessibleLabel: line.member.statusLabel, paused: false, buttonTitle: line.member.title,
    accessibleName: queueMemberAccessibleName(line.member.title, workflowLabel, line.member.statusLabel), native: undefined };
  const item = line.item;
  const surface = item.attempts.find(attempt => attempt.runId === selectedRunId) ?? item.representative;
  const pause = queuePauseLabel(surface), status = dsStatusOf(surface.status), title = queueRowTitle(surface);
  return { key: String(surface.runId), title, status: surface.status, paused: pause === "Paused",
    statusLabel: pause ?? surface.outcome?.label ?? statusText(status), statusAccessibleLabel: pause ?? surface.outcome?.label ?? statusAccessibleName(status), buttonTitle: surface.subtitle.state === "present" ? surface.subtitle.value : surface.subtitle.reason,
    accessibleName: queueMemberAccessibleName(title, workflowLabel, pause ?? surface.outcome?.label ?? statusAccessibleName(status)),
    native: { surface, item } };
}

export function queueMemberRollup(surface: OperationSurfaceWire | QueueBatch, members: readonly QueueSurfaceWire[]) {
  if (!("kind" in surface) && surface.recordMembers === undefined) return surface.memberRollup;
  const statuses = queueMemberLines(surface, members).map(line => line.kind === "run" ? line.item.representative.status : line.member.status);
  return { total: statuses.length, terminal: statuses.filter(status => ["done", "failed", "cancelled", "partial"].includes(status)).length,
    failed: statuses.filter(status => status === "failed").length };
}

export type QueueKeyboardEntry = Readonly<{ key: string; status: QueueSurfaceWire["status"] } & (
  { kind: "run"; runId: string } | { kind: "record"; member: QueueRecordMember })>;

/* ── the panel ───────────────────────────────────────────────────────────── */

/** Inline and hidden children remain within their parent even when that parent is unloaded. */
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
    if (parent === undefined) return current.parent.workflowId;
    current = parent;
  }
  return current.workflowId;
}

/** Keyboard traversal follows drawn rows, including expanded members. */
export function queueKeyboardEntries(
  surfaces: readonly QueueSurfaceWire[], sort: QueueSortKey = "attention", nowIso: string = new Date(0).toISOString(), order: QueueOrder = "newest",
): readonly QueueKeyboardEntry[] {
  const { top, membersOf } = partition(surfaces);
  const { displayTop, itemByRunId } = queueItemLayout(top);
  const entries: QueueKeyboardEntry[] = [];
  const append = (surface: QueueSurfaceWire, item: QueueItemGroup): void => {
    entries.push(...item.attempts.toReversed().map(attempt => ({ kind: "run" as const, key: String(attempt.runId),
      runId: String(attempt.runId), status: item.representative.status })));
    if (surface.surfaceKind !== "operation") return;
    for (const line of queueMemberLines(surface, membersOf.get(surface.runId) ?? [])) {
      if (line.kind === "run") append(line.item.representative, line.item);
      else entries.push({ kind: "record", key: line.key, member: line.member, status: line.member.status });
    }
  };
  for (const group of queueDisplayGroups(displayTop, sort, nowIso, order)) for (const surface of group.rows) {
    if ("kind" in surface) {
      for (const line of queueMemberLines(surface, [])) if (line.kind === "run") append(line.item.representative, line.item);
      continue;
    }
    const item = itemByRunId.get(String(surface.runId));
    if (item === undefined) throw new Error(`queue keyboard order lost item ${String(surface.itemId)}`);
    append(surface, item);
  }
  return entries;
}

export function visibleQueueKeys(surfaces: readonly QueueSurfaceWire[], sort: QueueSortKey = "attention", nowIso: string = new Date(0).toISOString(), order: QueueOrder = "newest"): readonly string[] {
  return queueKeyboardEntries(surfaces, sort, nowIso, order).map(entry => entry.key);
}

/** Attention shortcuts use the same visible order and bands as the queue. */
export function attentionQueueKeys(surfaces: readonly QueueSurfaceWire[], sort: QueueSortKey = "attention", nowIso: string = new Date(0).toISOString(), order: QueueOrder = "newest"): readonly string[] {
  return queueKeyboardEntries(surfaces, sort, nowIso, order).filter(entry => bandOf(dsStatusOf(entry.status)) === "attention").map(entry => entry.key);
}

export interface QueueBatch extends QueueSortRow {
  readonly kind: "batch";
  readonly key: string;
  readonly id: string;
  readonly version: number;
  readonly groupInQueue: boolean;
  readonly layout: "items" | "batch";
  readonly workflowId: QueueSurfaceWire["workflowId"];
  readonly origin: Extract<QueueSurfaceWire["session"], { state: "present" }>["origin"];
  readonly representative: QueueSurfaceWire;
  readonly items: readonly QueueItemGroup[];
  readonly members: readonly QueueSurfaceWire[];
  readonly history: readonly QueueSurfaceWire[];
  readonly band: QueueBandKey;
}

/** A day-scoped presentation, never a synthetic run or a complete-session claim. */
export function queueBatches(rows: readonly QueueSurfaceWire[]): readonly QueueBatch[] {
  const groups = new Map<string, QueueSurfaceWire[]>();
  for (const row of rows) {
    if (row.parent !== null || row.surfaceKind === "operation" || row.session.state !== "present" || row.session.presentation === undefined) continue;
    const members = groups.get(row.session.sessionId) ?? [];
    members.push(row);
    groups.set(row.session.sessionId, members);
  }
  return [...groups.entries()].map(([id, rows]) => {
    const first = rows[0];
    if (first === undefined || first.session.state !== "present" || first.session.presentation === undefined) throw new Error("batch has no presentation");
    const presentation = first.session.presentation;
    const attempts = new Set<string>();
    for (const row of rows) {
      const session = row.session;
      if (session.state !== "present" || session.presentation === undefined) throw new Error("batch member lacks item identity");
      if (row.workflowId !== first.workflowId || session.presentation.version !== presentation.version || session.presentation.layout !== presentation.layout || session.presentation.groupInQueue !== presentation.groupInQueue || session.presentation.startedAt !== presentation.startedAt
        || JSON.stringify(session.origin) !== JSON.stringify(first.session.origin)) throw new Error("batch members disagree about their presentation");
      const attempt = JSON.stringify([row.itemId, row.attempt]);
      if (attempts.has(attempt)) throw new Error("batch has duplicate item attempt");
      attempts.add(attempt);
    }
    const items = groupQueueAttempts(rows).map(item => ({ ...item,
      representative: item.attempts.reduce((current, attempt) => attempt.attempt > current.attempt ? attempt : current, item.representative),
    }));
    const members = items.map(item => item.representative);
    const latestIds = new Set(members.map(row => row.runId));
    const history = rows.filter(row => !latestIds.has(row.runId));
    const band = BAND_ORDER.find(key => members.some(row => bandOf(dsStatusOf(row.status)) === key));
    if (band === undefined) throw new Error("batch has no queue band");
    const statuses = members.filter(row => bandOf(dsStatusOf(row.status)) === band).map(row => row.status);
    let status = [...statuses].sort((a, b) => SORT_STATUS_RANK[dsStatusOf(a)] - SORT_STATUS_RANK[dsStatusOf(b)])[0];
    if (status === undefined) throw new Error("batch has no status");
    if (band === "finished" && statuses.includes("done") && statuses.includes("cancelled") && status === "done") status = "partial";
    const absentEnd = { state: "absent" as const, reason: band === "finished"
      ? "A person's recorded end time is unavailable." : "People on this day are still in progress." };
    const endedAt = band === "finished" && members.every(row => row.endedAt.state === "present")
      ? members.reduce<QueueSurfaceWire["endedAt"]>((latest, row) => row.endedAt.state === "present"
        && (latest.state === "absent" || Date.parse(row.endedAt.value) > Date.parse(latest.value)) ? row.endedAt : latest, absentEnd)
      : absentEnd;
    return { kind: "batch", key: `batch:${id}`, id, ...presentation, workflowId: first.workflowId, origin: first.session.origin,
      representative: first, items, members, history, band, status, endedAt };
  });
}

/** Consume the served batch layout without choosing workflow eligibility. */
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

/** How a surface reaches its served actions. The default is honest emptiness. */
export type QueueActionsOf = (surface: QueueSurfaceWire) => readonly ActionDescriptorWire[];

export const NO_ACTIONS: QueueActionsOf = () => [];
export const NO_MEMBERS: readonly QueueSurfaceWire[] = [];

/** The served pipeline, one segment per step.
 * The state vocabulary is the wire's own closed enum; each state gets a token */
export const STEP_TONE: Record<PipelineStep["state"], string> = {
  done: "bg-ui-info",
  active: "bg-ui-info ring-1 ring-ui-info ring-offset-1 ring-offset-[var(--ds-surface-1)]",
  pending: "bg-[var(--ds-border)]",
  failed: "bg-[var(--ds-danger)]",
  blocked: "bg-[var(--ds-status-waiting-mark)]",
  skipped: "bg-[var(--ds-border-subtle)]",
  // the pipeline's own `cancelled` arm, in the same hue the run-detail timeline
  // draws a cancelled step: one span, one word, one colour.
  cancelled: "bg-[var(--ds-status-cancelled-mark)]",
};

/** One step, including only served measurements.
 * Ported from the demo's own `MicroSteps` title */
export function stepTitle(step: PipelineStep): string {
  const duration = step.durationSec === undefined ? "" : ` ${formatDuration(step.durationSec)}`;
  const executions = step.executions === undefined ? "" : ` ×${String(step.executions)}`;
  return `${step.label}${duration}${executions} (${step.state})`;
}

type RowChipTone = "neutral" | "info" | "warning" | "rehearsal";

const ROW_CHIP_TONE: Record<RowChipTone, string> = {
  neutral: "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-recess-fg-quiet)]",
  info: "border-[color:var(--ds-info-border)] bg-[var(--ds-info-bg)] text-[color:var(--ds-info-fg)]",
  warning: "border-[color:var(--ds-status-waiting-border)] bg-[var(--ds-status-waiting-bg)] text-[color:var(--ds-status-waiting-fg)]",
  /* A rehearsal is not a status: the neutral chip box with the rehearsal's own quiet ink. */
  rehearsal: "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-rehearsal-fg)]",
};

export const rowChip = (tone: RowChipTone, extra?: string): string =>
  cn(
    // Chips truncate inside their borders; wrapping would spill values outside their track.
    "inline-flex shrink-0 items-center border text-ellipsis",
    dsClip.token,
    "h-[var(--ds-h-xs)] gap-[var(--ds-space-tight)] px-[var(--ds-space-snug)]",
    dsRadius.sm,
    dsText.micro,
    dsText.flush,
    ROW_CHIP_TONE[tone],
    extra,
  );

export const PANEL_EXPLANATION: Record<QueueSurfaceWire["panelKind"], string> = {
  run: "Opening it shows the logs, recorded values, screenshots and operator decisions.",
  review: "Opening it shows the run's logs and review status.",
  group: "Opening it lists the people it holds, attention first, and you can open any one of them from there.",
  member: "Opening it walks the set — previous, next, and a checked mark so you keep your place in it.",
};

/** Render only the served live message; absence must not receive manufactured progress text. */
export const SUBLINE_TONE: Record<ProposedStatus, string> = {
  waiting: "text-ui-info",
  failed: "text-ui-danger",
  parked: "text-[color:var(--ds-status-parked-fg)]",
  running: "text-[color:var(--ds-status-running-fg)]",
  cancelling: "text-[color:var(--ds-status-running-fg)]",
  queued: "text-[color:var(--ds-fg-muted)]",
  verifiedDone: "text-[color:var(--ds-fg-muted)]",
  doneWarnings: "text-[color:var(--ds-fg-muted)]",
  cancelled: "text-[color:var(--ds-fg-muted)]",
};

/** A parked write's outcome is unknown: the server withholds these until it is answered. */
export const PARKED_WITHHELD: ReadonlySet<string> = new Set(["rerun", "delete", "cancel", "cancel-tree"]);
export const PARKED_NOTE = "Open the run to check the write.";
