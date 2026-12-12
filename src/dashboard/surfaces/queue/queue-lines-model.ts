import { dsStatusOf, type ProposedStatus } from "../shared/status/status-model.js";
import { bandOf, type QueueBandKey } from "./queue-bands-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { NO_MEMBERS } from "./queue-members-model.js";
import type { QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";
import type { QueueRowProps } from "./queue-row.js";

type DisplayRow = QueueSurfaceWire | QueueBatch;
type MembersOf = ReadonlyMap<string, readonly QueueSurfaceWire[]>;
type QueueBandGroup = { key: QueueBandKey | null; label: string; rows: readonly DisplayRow[] };

export type QueueLine = { kind: "band"; band: QueueBandGroup } | { kind: "digest" } | { kind: "row"; surface: DisplayRow };

export interface QueueDigest {
  readonly done: number;
  readonly warned: number;
  readonly failed: number;
  readonly cancelled: number;
}

export function queueLines(bands: readonly QueueBandGroup[], showDigest: boolean): QueueLine[] {
  return bands.flatMap(band => band.rows.length === 0 ? [] : [
    ...(band.key === null ? [] : [{ kind: "band" as const, band }]),
    ...(band.key === "finished" && showDigest ? [{ kind: "digest" as const }] : []),
    ...band.rows.map(surface => ({ kind: "row" as const, surface })),
  ]);
}

export function queueDigest(displayTop: readonly DisplayRow[]): QueueDigest {
  const finished = displayTop.filter((surface) => bandOf(dsStatusOf(surface.status)) === "finished");
  const digestOf = (status: ProposedStatus): number =>
    finished.filter((surface) => dsStatusOf(surface.status) === status).length;
  return {
    done: digestOf("verifiedDone"),
    warned: digestOf("doneWarnings"),
    failed: digestOf("failed"),
    cancelled: digestOf("cancelled"),
  };
}

export function rowHolds(surface: DisplayRow, runId: string, itemByRunId: ReadonlyMap<string, QueueItemGroup>, membersOf: MembersOf): boolean {
  if ("kind" in surface) return [...surface.members, ...surface.history].some(row => String(row.runId) === runId);
  const item = itemByRunId.get(String(surface.runId));
  return (item?.attempts ?? []).some(attempt => String(attempt.runId) === runId)
    || (membersOf.get(String(surface.runId)) ?? NO_MEMBERS).some(member => String(member.runId) === runId);
}

export function queueLineKey(line: QueueLine, itemByRunId: ReadonlyMap<string, QueueItemGroup>): string {
  if (line.kind === "band") return `band:${line.band.key}`;
  if (line.kind === "digest") return "digest";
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

export function queueRowPropsEqual(before: QueueRowProps, after: QueueRowProps): boolean {
  const { state: beforeState, handlers: beforeHandlers, ...beforeProps } = before;
  const { state: afterState, handlers: afterHandlers, ...afterProps } = after;
  const { selectedRunId: beforeSelected, ...beforeView } = beforeState;
  const { selectedRunId: afterSelected, ...afterView } = afterState;
  if (!shallowEqual(beforeProps, afterProps) || !shallowEqual(beforeHandlers, afterHandlers)
    || !shallowEqual(beforeView, afterView)) return false;
  if (beforeSelected === afterSelected) return true;
  return !rowBelongsTo(after, beforeSelected) && !rowBelongsTo(after, afterSelected);
}
