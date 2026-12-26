import { isDeepStrictEqual } from "node:util";
import { DashboardStreamEnvelopeSchema, type DashboardStreamEnvelope, type StreamRow } from "../../../../models/dashboard/subscription.js";
import type { RunId } from "../../../../rules/identity/ids.js";
import { queueRowBasis, type QueuePatchBasis } from "../../../runs/projections/run-queue-projection.js";
import { framedSnapshotEnvelope } from "./stream-snapshot-envelope.js";
import type { ChangeEnvelope, OutboxEntry, ProjectionCursor, StreamOutbox, SyncRowModel, RunPanelRow } from "./stream-outbox.js";
import { cursorNumber } from "./stream-replay.js";

function provesStatusPatch(before: QueuePatchBasis, after: QueuePatchBasis, target: RunId): boolean {
  if (before.shared !== after.shared || before.rows.length !== after.rows.length) return false;
  return after.rows.every((row, index) => {
    const held = before.rows[index];
    return held?.runId === row.runId && (row.runId === target
      ? held.status !== row.status && held.rowRevision < row.rowRevision
      : held.fingerprint === row.fingerprint);
  });
}

export function resetNow(cursor: ProjectionCursor): DashboardStreamEnvelope {
  return DashboardStreamEnvelopeSchema.parse({
    type: "reset-required",
    reason: "cursor-expired",
    cursor,
  });
}

export function statusOnly(entry: OutboxEntry): boolean {
  return entry.kind === "change" && entry.change.day === undefined && entry.change.monthCountResult === undefined
    && entry.reads.length === 0 && entry.rows.length + entry.sync.length === 1
    && (entry.rows[0] ?? entry.sync[0])?.model === "notification-status";
}

function advanceNotes(owner: StreamOutbox, envelope: Extract<DashboardStreamEnvelope, { type: "run-notes" }>): void {
  if (owner.logsPosition === undefined) return;
  for (const { native } of envelope.notes) {
    if (native.order === owner.logsPosition + 1) owner.logsPosition = native.order;
  }
}

function canCover({ value }: RunPanelRow): boolean {
  if (value.state !== "available") return false;
  const { detail, logs, sections } = value;
  return detail.captures?.state === "absent" && detail.gate.state === "absent" && sections.length === 0
    && !detail.availableSections.includes("receipt") && detail.context.evidenceFacts === 0 && detail.settledSaveDecisions === undefined
    && !logs.rows.some(row => row.kind !== "note" || row.note.screenshot !== undefined);
}

export class StreamDelivery {
  cursor: ProjectionCursor;
  readonly held = new Set<OutboxEntry>();
  readonly #syncRows = new Map<SyncRowModel, StreamRow>();
  #handedBasis: QueuePatchBasis | undefined;

  constructor(cursor: ProjectionCursor) {
    this.cursor = cursor;
  }

  supersededStatus(outbox: readonly OutboxEntry[], incoming: OutboxEntry): number {
    if (!statusOnly(incoming)) return -1;
    for (let index = outbox.length - 1; index >= 0; index--) {
      const queued = outbox[index];
      if (this.held.has(queued) || queued.kind === "snapshot" || queued.kind === "pending-snapshot") break;
      if (statusOnly(queued)) return index;
    }
    return -1;
  }

  clearRows(): void {
    this.#syncRows.clear();
  }

  reset(): void {
    this.clearRows();
    this.#handedBasis = undefined;
  }

  handOut(entry: OutboxEntry, owner: StreamOutbox, noteSyncRow: (owner: StreamOutbox, row: Exclude<StreamRow, RunPanelRow>) => void): DashboardStreamEnvelope {
    this.held.delete(entry);
    if (entry.kind === "ready") {
      if (entry.envelope.type === "reset-required") {
        this.reset();
      }
      if (entry.envelope.type === "run-notes") advanceNotes(owner, entry.envelope);
      if (entry.envelope.type === "notification-publication") this.#syncRows.delete("notification-list");
      return entry.envelope;
    }
    if (entry.kind === "pending-snapshot") throw new Error("dashboard stream handed out a snapshot its read has not answered");
    const rows = [...entry.rows, ...entry.sync.map(read => {
      if (read.row === undefined) throw new Error("dashboard stream handed out a sync row before its read answered");
      return read.row;
    }), ...entry.reads.map(read => {
      if (read.row === undefined) throw new Error(`dashboard stream handed out ${read.key} without its row`);
      return read.row;
    })].filter(row => {
      if (row.model === "run-panel") {
        owner.coverageKey = owner.coveredLogs && canCover(row) ? entry.reads.find(read => read.row === row)?.coverageKey : undefined;
        owner.logsPosition = row.value.state === "available" ? row.value.logsPosition : undefined;
        return true;
      }
      const previous = this.#syncRows.get(row.model);
      if (entry.kind === "snapshot" && isDeepStrictEqual(previous, row)) return false;
      this.#syncRows.set(row.model, row);
      noteSyncRow(owner, row);
      return true;
    });
    if (entry.kind === "snapshot") return this.#snapshot(entry, rows);
    return this.#change(entry, rows);
  }

  #snapshot(entry: Extract<OutboxEntry, { kind: "snapshot" }>, rows: StreamRow[]): DashboardStreamEnvelope {
    const { cursor, patchBasis, statusPatch } = entry.frame;
    const handedBasis = this.#handedBasis, handedCursor = this.cursor;
    this.cursor = cursor;
    this.#handedBasis = patchBasis;
    if (statusPatch?.day !== undefined && patchBasis !== undefined && handedBasis !== undefined
      && (cursorNumber(cursor) ?? 0) > (cursorNumber(handedCursor) ?? 0)
      && provesStatusPatch(handedBasis, patchBasis, statusPatch.day.target.runId)) {
      return { ...statusPatch, after: handedCursor, rows };
    }
    if (rows.length > 0) return framedSnapshotEnvelope(entry.frame, rows);
    entry.frame.bare ??= framedSnapshotEnvelope(entry.frame, []);
    return entry.frame.bare;
  }

  #change(entry: Extract<OutboxEntry, { kind: "change" }>, rows: StreamRow[]): ChangeEnvelope {
    const envelope: ChangeEnvelope = { ...entry.change, after: this.cursor, rows };
    this.cursor = entry.change.cursor;
    if (envelope.day !== undefined && this.#handedBasis !== undefined) {
      const patch = envelope.day;
      const before = this.#handedBasis;
      const index = before.rows.findIndex(row => row.runId === patch.target.runId);
      if (patch.operation === "replace-queue-surface" && index !== -1 && before.rows[index].rowRevision <= patch.target.rowRevision) {
        const rows = [...before.rows];
        rows[index] = queueRowBasis(patch.replacement);
        this.#handedBasis = { ...before, rows };
      } else if (patch.operation !== "advance-queue-revision" || index !== -1) this.#handedBasis = undefined;
    }
    return envelope;
  }
}
