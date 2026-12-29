import { plural } from "../shared/status/format.js";
import { sortQueueBand, type QueueOrder, type QueueSortKey } from "./queue-bands-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import type { QueueGrouping } from "./queue-grouping-model.js";
import { memberTarget } from "./queue-members-fold-model.js";
import { NO_MEMBERS, queueMemberKey, queueMemberStatus, servedMemberLines, type QueueMemberLine } from "./queue-members-model.js";
import { isNeedsDuo, queueRowTitle, type QueueItemGroup, type QueueSurfaceWire } from "./queue-model.js";
import type { QueueRowProps } from "./queue-row.js";
import type { QueueFilterScope, QueueHandlers, QueueViewState } from "./queue.js";

export type QueueReview = Readonly<{ count: number; text: string; name: string; onOpen?: () => void }>;

type Selection = Pick<QueueViewState, "selectedRunId" | "selectedMember">;

export function holdsSelection(line: QueueMemberLine, { selectedRunId, selectedMember }: Selection): boolean {
  if (line.kind === "record") return selectedMember !== undefined && queueMemberKey(selectedMember) === line.key;
  return line.item.attempts.some(attempt => String(attempt.runId) === selectedRunId);
}

function isOpen(line: QueueMemberLine, state: Selection): boolean {
  const { runId } = line.kind === "record" ? memberTarget(line.member).target : line.item.representative;
  return holdsSelection(line, state) && String(runId) === state.selectedRunId;
}

function runCanBeReviewed(run: QueueSurfaceWire): boolean {
  return run.needsSaveAnswer !== true && run.workflowUnavailable !== true && run.pauseControl?.state !== "unavailable" && !isNeedsDuo(run);
}

function runNeedsReview(run: QueueSurfaceWire): boolean {
  return run.status === "awaiting-approval" && runCanBeReviewed(run);
}

function targetRun({ member }: Extract<QueueMemberLine, { kind: "record" }>, members: readonly QueueSurfaceWire[]): QueueSurfaceWire | undefined {
  const { target } = memberTarget(member);
  return members.find(run => run.runId === target.runId);
}

function recordWaits({ member, needsSaveAnswer }: Extract<QueueMemberLine, { kind: "record" }>): boolean {
  const { status, label } = queueMemberStatus(member);
  return !needsSaveAnswer && status === "awaiting-approval" && label !== "Ready";
}

function needsReview(line: QueueMemberLine, members: readonly QueueSurfaceWire[]): boolean {
  if (line.kind === "run") return runNeedsReview(line.item.representative);
  if (!recordWaits(line)) return false;
  const run = targetRun(line, members);
  return run !== undefined && runCanBeReviewed(run);
}

function nextReview(people: readonly QueueMemberLine[], waiting: ReadonlySet<QueueMemberLine>, state: Selection): QueueMemberLine | undefined {
  const at = people.findIndex(line => holdsSelection(line, state));
  const shown = people[at];
  if (shown !== undefined && waiting.has(shown) && !isOpen(shown, state)) return shown;
  return people.slice(at + 1).find(line => waiting.has(line)) ?? people.find(line => waiting.has(line));
}

function openLine(line: QueueMemberLine, { onSelect, onOpenMember }: QueueHandlers): void {
  if (line.kind === "run") onSelect(String(line.item.representative.runId));
  else onOpenMember?.(memberTarget(line.member));
}

function lineTitle(line: QueueMemberLine): string {
  return line.kind === "run" ? queueRowTitle(line.item.representative) : line.member.title;
}

type People = Readonly<{ people: readonly QueueMemberLine[]; members: readonly QueueSurfaceWire[]; missing: number; filtered: boolean }>;

function reviewOf({ people, members, missing, filtered }: People, { state, handlers }: QueueRowProps): QueueReview | undefined {
  const waiting = new Set(people.filter(line => (line.kind === "run" || handlers.onOpenMember !== undefined) && needsReview(line, members)));
  const next = nextReview(people, waiting, state);
  if (next === undefined) return undefined;
  const scope = filtered ? "shown " : missing > 0 ? "loaded " : "";
  const text = `${String(waiting.size)} ${scope}${waiting.size === 1 ? "needs" : "need"} review`;
  const open = isOpen(next, state);
  const unloaded = missing > 0 ? `, ${plural(missing, "person", "people")} not loaded` : "";
  return { count: waiting.size, text, name: `${text}, ${open ? `${lineTitle(next)} is open` : `open ${lineTitle(next)}`}${unloaded}`,
    ...(open ? {} : { onOpen: () => openLine(next, handlers) }) };
}

export function groupReview(row: QueueRowProps, listsPeople: boolean): QueueReview | undefined {
  const { surface, batch, handlers, members = NO_MEMBERS, membersOf } = row;
  if (!listsPeople || handlers.onAction === undefined) return undefined;
  if (batch !== undefined) return reviewOf({ people: servedMemberLines(batch, members), members, missing: 0, filtered: false }, row);
  if (surface.surfaceKind !== "operation") return undefined;
  const people = servedMemberLines(surface, members, membersOf);
  const loaded = [surface, ...members];
  const missing = surface.recordMembers === undefined ? surface.memberRunIds.length - members.length
    : people.filter(line => line.kind === "record" && recordWaits(line) && targetRun(line, loaded) === undefined).length;
  return reviewOf({ people, members: loaded, missing, filtered: false }, row);
}

export function startReview(row: QueueRowProps): QueueReview | undefined {
  const started = row.itemGroup?.startedTogether;
  if (started === undefined || row.handlers.onAction === undefined) return undefined;
  const people = started.people.map(item => ({ kind: "run" as const, key: item.key, item }));
  return reviewOf({ people, members: NO_MEMBERS, missing: 0, filtered: started.filtered }, row);
}

function startOf({ session }: QueueSurfaceWire): string | undefined {
  return session.state === "present" && session.presentation?.layout === "items" && session.presentation.groupInQueue ? session.sessionId : undefined;
}

type ItemByRunId = ReadonlyMap<string, QueueItemGroup>;
type Listed = Readonly<{ sort: QueueSortKey; order: QueueOrder | undefined; group: QueueGrouping | undefined; nowIso: string; filter: QueueFilterScope | undefined }>;

function itemOf(items: ItemByRunId, { runId }: QueueSurfaceWire): QueueItemGroup {
  const item = items.get(String(runId));
  if (item === undefined) throw new Error(`queue start lost run ${String(runId)}`);
  return item;
}

function answeredInTurn(drawn: readonly QueueSurfaceWire[], items: ItemByRunId, order: QueueOrder, nowIso: string): readonly QueueSurfaceWire[] {
  const waiting = drawn.filter(runNeedsReview);
  const inStart = new Set(drawn);
  const served = [...new Set(items.values())].map(item => item.representative).filter(row => inStart.has(row));
  let turn = 0;
  return sortQueueBand(served, order, nowIso).map(row => runNeedsReview(row) ? waiting[turn++] : row);
}

export function withStartedTogether(items: ItemByRunId, drawn: readonly (QueueSurfaceWire | QueueBatch)[], listed: Listed): ItemByRunId {
  const { sort, order = "newest", group = "status", nowIso, filter } = listed;
  const waitingApart = sort === "attention" || group === "status";
  const starts = Map.groupBy(drawn.flatMap(row => "kind" in row ? [] : [row]), startOf);
  starts.delete(undefined);
  const listedItems = new Map(items);
  for (const rows of starts.values()) {
    const first = rows.find(runNeedsReview);
    if (first === undefined) continue;
    const item = itemOf(items, first);
    const people = waitingApart ? answeredInTurn(rows, items, sort === "attention" ? order : sort, nowIso) : rows;
    const startedTogether = { people: people.map(row => itemOf(items, row)), filtered: filter?.kind === "status" };
    for (const { runId } of item.attempts) listedItems.set(String(runId), { ...item, startedTogether });
  }
  return listedItems;
}
