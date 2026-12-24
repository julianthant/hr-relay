import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { dsStatusOf } from "../shared/status/status-model.js";
import { hourGroups, placedGroups, queueDisplayGroups, rowBand, type QueueGrouping, type QueueHeadingKey, type QueueOrder, type QueueSortKey } from "./queue-bands-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { queueItemKey } from "./queue-items-model.js";
import { memberNeed } from "./queue-members-fold-model.js";
import { NO_MEMBERS } from "./queue-members-model.js";
import type { QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";
import type { QueueRowProps } from "./queue-row.js";
import type { QueueHandlers } from "./queue.js";

type DisplayRow = QueueSurfaceWire | QueueBatch;
type MembersOf = ReadonlyMap<string, readonly QueueSurfaceWire[]>;
type QueueBandGroup = { key: QueueHeadingKey; label: string; rows: readonly DisplayRow[]; moved?: ReadonlySet<DisplayRow> };

export type QueueLine = { kind: "band"; band: QueueBandGroup } | { kind: "row"; surface: DisplayRow } | { kind: "fold"; hidden: number };

type QueuePlaces = Readonly<{ bands: readonly QueueBandGroup[]; rows: ReadonlyMap<string, Readonly<{ band: QueueHeadingKey; index: number }>> }>;

const DONE_SHOWN = 5;

export function queueBands(
  rows: readonly DisplayRow[], membersOf: MembersOf,
  { sort, order = "newest", group = "status", nowIso }: { sort: QueueSortKey; order?: QueueOrder; group?: QueueGrouping; nowIso: string },
): readonly QueueBandGroup[] {
  const placeOf = (row: DisplayRow) => rowBand(row, "kind" in row ? undefined : memberNeed(row, membersOf.get(String(row.runId)) ?? NO_MEMBERS, membersOf));
  if (group === "time") return sort === "attention" ? hourGroups(rows, order, nowIso, row => placeOf(row) === "attention") : hourGroups(rows, sort, nowIso, () => false);
  if (sort !== "attention") return queueDisplayGroups(rows, sort, nowIso, order);
  return placedGroups(rows, order, nowIso, placeOf);
}

export function queueLines(bands: readonly QueueBandGroup[], done: Readonly<{ open: boolean; folds: boolean }>, isSelected: (row: DisplayRow) => boolean): QueueLine[] {
  const hasOpenWork = bands.some(band => band.key !== "finished" && band.key !== "cancelled" && band.rows.length > 0);
  return bands.flatMap((band): QueueLine[] => {
    if (band.rows.length === 0) return [];
    const foldable = done.folds && band.key === "finished" && hasOpenWork && band.rows.length > DONE_SHOWN + 1;
    const folded = foldable && !done.open && !band.rows.slice(DONE_SHOWN).some(isSelected);
    const shown = folded ? band.rows.filter((row, index) => index < DONE_SHOWN || band.moved?.has(row) === true) : band.rows;
    const hidden = band.rows.length - shown.length;
    return [
      ...(band.key === null ? [] : [{ kind: "band" as const, band }]),
      ...shown.map(surface => ({ kind: "row" as const, surface })),
      ...(hidden > 0 || (foldable && done.open) ? [{ kind: "fold" as const, hidden }] : []),
    ];
  });
}

function placeKey(row: DisplayRow): string {
  return "kind" in row ? row.key : queueItemKey(row);
}

function queuePlaces(bands: readonly QueueBandGroup[]): QueuePlaces {
  const placed = bands.flatMap(({ key, rows }) => rows.map(row => ({ band: key, row })));
  return { bands, rows: new Map(placed.map(({ band, row }, index) => [placeKey(row), { band, index }] as const)) };
}

export function heldBands(bands: readonly QueueBandGroup[], held: QueuePlaces | undefined): readonly QueueBandGroup[] {
  if (held === undefined) return bands;
  const placed = bands.flatMap(({ key, rows }) => rows.map(row => ({ own: key, band: key, index: Number.MAX_SAFE_INTEGER, ...held.rows.get(placeKey(row)), row })));
  const kept = new Set(held.bands.map(band => band.key));
  return [...held.bands, ...bands.filter(band => !kept.has(band.key))].map(band => {
    const drawn = placed.filter(entry => entry.band === band.key).sort((a, b) => a.index - b.index);
    return { ...band, rows: drawn.map(entry => entry.row), moved: new Set(drawn.filter(entry => entry.own !== band.key).map(entry => entry.row)) };
  });
}

let windowBlurs = 0;

function subscribeBlur(changed: () => void): () => void {
  const blurred = () => {
    windowBlurs += 1;
    changed();
  };
  window.addEventListener("blur", blurred);
  return () => { window.removeEventListener("blur", blurred); };
}

export function useHeldPlaces(listing: string) {
  const blurs = useSyncExternalStore(subscribeBlur, () => windowBlurs, () => 0);
  const scope = `${listing}:${String(blurs)}`;
  const [held, setHeld] = useState<Readonly<{ scope: string; places: QueuePlaces }>>();
  const current = held?.scope === scope;
  if (held !== undefined && !current) setHeld(undefined);
  return {
    held: current ? held.places : undefined,
    hold: (bands: readonly QueueBandGroup[]) => { setHeld({ scope, places: queuePlaces(bands) }); },
    release: () => { setHeld(undefined); },
  };
}

export function useSteadyHandlers(handlers: QueueHandlers): QueueHandlers {
  const latest = useRef(handlers);
  latest.current = handlers;
  const names = Object.entries(handlers).flatMap(([name, handler]) => handler === undefined ? [] : [name]).join(" ");
  return useMemo((): QueueHandlers => {
    const served = new Set(names.split(" "));
    return {
      onSelect: runId => latest.current.onSelect(runId),
      onOpenMember: served.has("onOpenMember") ? member => latest.current.onOpenMember?.(member) : undefined,
      onAction: served.has("onAction") ? (action, target) => latest.current.onAction?.(action, target) : undefined,
      onToggleWell: served.has("onToggleWell") ? key => latest.current.onToggleWell?.(key) : undefined,
      onOpenRoster: served.has("onOpenRoster") ? runId => latest.current.onOpenRoster?.(runId) : undefined,
      onOpenParent: served.has("onOpenParent") ? parent => latest.current.onOpenParent?.(parent) : undefined,
      onOpenLinked: served.has("onOpenLinked") ? link => latest.current.onOpenLinked?.(link) : undefined,
      onRenameTitle: served.has("onRenameTitle") ? (runId, name) => latest.current.onRenameTitle?.(runId, name) : undefined,
    };
  }, [names]);
}

export type KeptSelection = ReadonlySet<string> | undefined;

export function keptSelection(before: KeptSelection, selection: readonly string[], folding: boolean): KeptSelection {
  if (folding) return undefined;
  return selection.every(id => before?.has(id) === true) ? before : new Set([...before ?? [], ...selection]);
}

export function warnedCount(rows: readonly DisplayRow[]): number {
  return rows.filter(row => dsStatusOf(row.status) === "doneWarnings").length;
}

export function rowHolds(surface: DisplayRow, runId: string, itemByRunId: ReadonlyMap<string, QueueItemGroup>, membersOf: MembersOf): boolean {
  if ("kind" in surface) return [...surface.members, ...surface.history].some(row => String(row.runId) === runId);
  const item = itemByRunId.get(String(surface.runId));
  return (item?.attempts ?? []).some(attempt => String(attempt.runId) === runId)
    || (membersOf.get(String(surface.runId)) ?? NO_MEMBERS).some(member => String(member.runId) === runId);
}

export function queueLineKey(line: QueueLine, itemByRunId: ReadonlyMap<string, QueueItemGroup>): string {
  if (line.kind === "band") return `band:${line.band.key}`;
  if (line.kind === "fold") return "fold";
  if ("kind" in line.surface) return line.surface.key;
  return itemByRunId.get(String(line.surface.runId))?.key ?? String(line.surface.runId);
}

function shallowEqual(left: object, right: object): boolean {
  const entries = Object.entries(left);
  return entries.length === Object.keys(right).length
    && entries.every(([key, value]) => value === Reflect.get(right, key));
}

function ownsRun(props: QueueRowProps, id: string): boolean {
  return Boolean(String(props.surface.runId) === id || props.itemGroup?.attempts.some(attempt => String(attempt.runId) === id)
    || props.members?.some(member => String(member.runId) === id)
    || props.batch?.items.some(item => item.attempts.some(attempt => attempt.runId === id)));
}

function descendsFrom(props: QueueRowProps, id: string): boolean {
  const descendants = new Set([String(props.surface.runId)]);
  for (const parentId of descendants) for (const member of props.membersOf?.get(parentId) ?? []) {
    if (member.runId === id) return true;
    descendants.add(member.runId);
  }
  return false;
}

function rowBelongsTo(props: QueueRowProps, id: string | undefined): boolean {
  return id !== undefined && (ownsRun(props, id) || descendsFrom(props, id));
}

type Rows = readonly QueueSurfaceWire[];

function sameRows(before: Rows = NO_MEMBERS, after: Rows = NO_MEMBERS): boolean {
  return before.length === after.length && before.every((row, index) => row === after[index]);
}

function sameBatch(before: QueueBatch | undefined, after: QueueBatch | undefined): boolean {
  if (before === undefined || after === undefined) return before === after;
  return before.key === after.key && sameRows(before.members, after.members) && sameRows(before.history, after.history);
}

function samePeople(before: QueueRowProps, after: QueueRowProps): boolean {
  if (!sameRows(before.members, after.members)) return false;
  const people = new Set(after.members);
  for (const person of people) {
    const nested = after.membersOf?.get(person.runId);
    if (!sameRows(before.membersOf?.get(person.runId), nested)) return false;
    nested?.forEach(row => people.add(row));
  }
  return true;
}

export function queueRowPropsEqual(before: QueueRowProps, after: QueueRowProps): boolean {
  const { state: beforeState, handlers: beforeHandlers, batch: beforeBatch, itemGroup: beforeItem, members: _beforeMembers, membersOf: _beforeOf, ...beforeProps } = before;
  const { state: afterState, handlers: afterHandlers, batch: afterBatch, itemGroup: afterItem, members: _afterMembers, membersOf: _afterOf, ...afterProps } = after;
  const { selectedRunId: beforeSelected, kept: beforeKept, nowIso: _beforeNow, ...beforeView } = beforeState;
  const { selectedRunId: afterSelected, kept: afterKept, nowIso: _afterNow, ...afterView } = afterState;
  if (!shallowEqual(beforeProps, afterProps) || !shallowEqual(beforeHandlers, afterHandlers) || !shallowEqual(beforeView, afterView)) return false;
  if (!sameBatch(beforeBatch, afterBatch) || !sameRows(beforeItem?.attempts, afterItem?.attempts) || !samePeople(before, after)) return false;
  if (beforeKept !== afterKept && (after.batch !== undefined || after.surface.surfaceKind === "operation")) return false;
  if (beforeSelected === afterSelected) return true;
  return !rowBelongsTo(after, beforeSelected) && !rowBelongsTo(after, afterSelected);
}
