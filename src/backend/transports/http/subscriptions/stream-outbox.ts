import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import {
  DashboardStreamEnvelopeSchema,
  type DashboardStreamEnvelope,
  type StreamRow,
} from "../../../../models/dashboard/subscription.js";
import { DashboardDayWireSchema, type DashboardDayWire } from "../../../../models/dashboard/projection.js";
import type { ProjectionCursorSchema, RunId } from "../../../../rules/identity/ids.js";
import { queueRowBasis, type QueuePatchBasis, type RunQueueProjectionChange } from "../../../runs/projections/run-queue-projection.js";

const CURSOR_PATTERN = /^pc:([1-9]\d*)$/;

export type ProjectionCursor = z.infer<typeof ProjectionCursorSchema>;
export type ChangeEnvelope = Extract<DashboardStreamEnvelope, { type: "change" }>;
type SnapshotEnvelope = Extract<DashboardStreamEnvelope, { type: "snapshot" }>;
export type RunPanelRow = Extract<StreamRow, { model: "run-panel" }>;
export type SyncRowModel = Exclude<StreamRow, { model: "run-panel" }>["model"];

export type PublicationEnvelope = Extract<DashboardStreamEnvelope, { type: "notification-publication" }>;
export type UnstampedPublication = Omit<PublicationEnvelope, "day">;
export type UnstampedChange = Omit<ChangeEnvelope, "after" | "rows">;
type StatusCandidate = NonNullable<Extract<RunQueueProjectionChange, { kind: "snapshot" }>["statusCandidate"]>;
export interface FramedDay {
  readonly cursor: ProjectionCursor;
  readonly position: number;
  readonly payloadJson: string;
  readonly payload: DashboardDayWire | undefined;
  readonly patchBasis: QueuePatchBasis | undefined;
  readonly statusPatch: UnstampedChange | undefined;
  bare?: SnapshotEnvelope;
}

export interface SnapshotRequest {
  readonly day: string;
  readonly origin: "handoff" | "change";
  recordsDay: boolean;
  statusCandidate: (StatusCandidate & { cursor: ProjectionCursor }) | undefined;
  readonly subscribers: Set<StreamOutbox>;
  readonly controller: AbortController;
  attempts: number;
}

export interface SyncRead {
  readonly model: SyncRowModel;
  readonly owners: Set<StreamOutbox>;
  row?: StreamRow;
  settled: boolean;
}

export interface RowRead {
  readonly key: RunId;
  readonly owners: Set<StreamOutbox>;
  readonly controller: AbortController;
  row?: RunPanelRow;
  settled: boolean;
  retry: boolean;
}

export interface RowsOf {
  readonly rows: readonly StreamRow[];
  readonly sync: readonly SyncRead[];
  readonly reads: readonly RowRead[];
}
export type OutboxEntry =
  | { readonly kind: "ready"; readonly envelope: Exclude<DashboardStreamEnvelope, ChangeEnvelope | SnapshotEnvelope> }
  | ({ readonly kind: "change"; readonly change: UnstampedChange } & RowsOf)
  | ({ readonly kind: "snapshot"; readonly frame: FramedDay } & RowsOf)
  | { readonly kind: "pending-snapshot"; readonly request: SnapshotRequest };

type SubscriberQueue =
  | {
      readonly state: "open";
      readonly outbox: readonly OutboxEntry[];
      readonly waiter?: (envelope: DashboardStreamEnvelope | undefined) => void;
    }
  | { readonly state: "reset-pending" }
  | { readonly state: "closed" };

export type RetainedEntry =
  | { readonly cursorNumber: number; readonly kind: "change"; readonly day: string; readonly change: UnstampedChange }
  | { readonly cursorNumber: number; readonly kind: "publication"; readonly publication: UnstampedPublication }
  | { readonly cursorNumber: number; readonly kind: "snapshot" };

export function cursorNumber(cursor: string): number | undefined {
  const match = CURSOR_PATTERN.exec(cursor);
  return match === null ? undefined : Number(match[1]);
}

function entryReady(entry: OutboxEntry): boolean {
  if (entry.kind === "pending-snapshot") return false;
  return entry.kind === "ready" || entry.sync.every(read => read.settled) && entry.reads.every(read => read.settled);
}

function provesStatusPatch(before: QueuePatchBasis, after: QueuePatchBasis, target: RunId): boolean {
  if (before.shared !== after.shared || before.rows.length !== after.rows.length) return false;
  return after.rows.every((row, index) => {
    const held = before.rows[index];
    return held?.runId === row.runId && (row.runId === target
      ? held.status !== row.status && held.rowRevision < row.rowRevision
      : held.fingerprint === row.fingerprint);
  });
}

const FRAMED_TEXT = Symbol("dashboard-stream-framed-text");

function framedSnapshotEnvelope(frame: FramedDay, rows: readonly StreamRow[]): SnapshotEnvelope {
  let payload = frame.payload;
  const envelope = {
    type: "snapshot" as const, topic: "dashboard-day" as const, cursor: frame.cursor, position: frame.position,
    get payload(): DashboardDayWire { return payload ??= DashboardDayWireSchema.parse(JSON.parse(frame.payloadJson)); },
    rows: [...rows],
  };
  const text = `{"type":"snapshot","topic":"dashboard-day","cursor":${JSON.stringify(frame.cursor)},"position":${JSON.stringify(frame.position)},`
    + `"payload":${frame.payloadJson},"rows":${JSON.stringify(envelope.rows)}}`;
  Object.defineProperty(envelope, FRAMED_TEXT, { value: text });
  return Object.freeze(envelope);
}

export function framedEnvelopeText(envelope: DashboardStreamEnvelope): string | undefined {
  const text: unknown = Object.getOwnPropertyDescriptor(envelope, FRAMED_TEXT)?.value;
  return typeof text === "string" ? text : undefined;
}

interface StreamOutboxDeps {
  readonly maxPending: number;
  readonly currentCursor: () => ProjectionCursor;
  readonly noteSyncRow: (subscriber: StreamOutbox, row: Exclude<StreamRow, RunPanelRow>) => void;
}

export class StreamOutbox {
  readonly day: string;
  readonly run: RunId | undefined;
  readonly #deps: StreamOutboxDeps;
  #phase: SubscriberQueue = { state: "open", outbox: [] };
  #handedCursor: ProjectionCursor;
  #handedBasis: QueuePatchBasis | undefined;
  #handedRunPanel = false;
  readonly #handedSyncRows = new Map<SyncRowModel, StreamRow>();
  #held = 0;
  framed?: PromiseWithResolvers<void>;

  constructor(day: string, run: RunId | undefined, deps: StreamOutboxDeps) {
    this.day = day;
    this.run = run;
    this.#deps = deps;
    this.#handedCursor = deps.currentCursor();
  }

  get isOpen(): boolean { return this.#phase.state === "open"; }
  get isClosed(): boolean { return this.#phase.state === "closed"; }

  get entries(): readonly OutboxEntry[] | undefined { return this.#phase.state === "open" ? this.#phase.outbox : undefined; }

  replay(cursor: ProjectionCursor, entries: readonly OutboxEntry[]): void {
    this.#handedCursor = cursor;
    this.#phase = { state: "open", outbox: entries };
    this.#held = entries.length;
  }

  drainInitial(initial: DashboardStreamEnvelope[]): void {
    const phase = this.#phase;
    if (phase.state !== "open") return;
    let ready = 0;
    for (const entry of phase.outbox) {
      if (ready === this.#deps.maxPending || !entryReady(entry)) break;
      initial.push(this.#handOut(entry));
      ready += 1;
    }
    this.#phase = { state: "open", outbox: phase.outbox.slice(ready) };
  }

  close(): void {
    const phase = this.#phase;
    this.#phase = { state: "closed" };
    this.#handedSyncRows.clear();
    if (phase.state === "open") {
      this.release(phase.outbox);
      phase.waiter?.(undefined);
    }
  }

  reset(envelope: Extract<DashboardStreamEnvelope, { type: "reset-required" }>): void {
    const entries = this.entries;
    if (entries === undefined) return;
    this.release(entries);
    if (envelope.reason === "generation-changed") this.#handedRunPanel = false;
    this.#held = 0;
    this.replace([]);
    this.push({ kind: "ready", envelope });
  }

  get pending(): number {
    if (this.#phase.state === "open") return this.#phase.outbox.length;
    if (this.#phase.state === "reset-pending") return 1;
    return 0;
  }

  replace(outbox: readonly OutboxEntry[]): void {
    const current = this.#phase;
    if (current.state !== "open") return;
    this.#phase = current.waiter === undefined ? { state: "open", outbox } : { state: "open", outbox, waiter: current.waiter };
  }

  release(entries: readonly OutboxEntry[]): void {
    for (const entry of entries) {
      if (entry.kind === "ready") continue;
      if (entry.kind === "pending-snapshot") {
        entry.request.subscribers.delete(this);
        if (entry.request.subscribers.size === 0) entry.request.controller.abort();
        this.framed?.resolve();
        continue;
      }
      for (const read of entry.sync) read.owners.delete(this);
      for (const read of entry.reads) {
        read.owners.delete(this);
        if (read.owners.size === 0 && !read.settled) read.controller.abort();
      }
    }
  }

  #handOut(entry: OutboxEntry): DashboardStreamEnvelope {
    if (this.#held > 0) this.#held -= 1;
    if (entry.kind === "ready") {
      if (entry.envelope.type === "reset-required") {
        this.#handedSyncRows.clear();
        this.#handedBasis = undefined;
        this.#handedRunPanel = false;
      }
      if (entry.envelope.type === "notification-publication") this.#handedSyncRows.delete("notification-list");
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
        this.#handedRunPanel = row.value.state === "available" && row.value.logsPosition !== undefined;
        return true;
      }
      const previous = this.#handedSyncRows.get(row.model);
      if (entry.kind === "snapshot" && isDeepStrictEqual(previous, row)) return false;
      this.#handedSyncRows.set(row.model, row);
      this.#deps.noteSyncRow(this, row);
      return true;
    });
    if (entry.kind === "snapshot") {
      const { cursor, patchBasis, statusPatch } = entry.frame;
      const handedBasis = this.#handedBasis, handedCursor = this.#handedCursor;
      this.#handedCursor = cursor;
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
    const envelope: ChangeEnvelope = { ...entry.change, after: this.#handedCursor, rows };
    this.#handedCursor = entry.change.cursor;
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

  deliver(): void {
    const phase = this.#phase;
    if (phase.state !== "open" || phase.waiter === undefined) return;
    const [head, ...rest] = phase.outbox;
    if (head === undefined || !entryReady(head)) return;
    this.#phase = { state: "open", outbox: rest };
    phase.waiter(this.#handOut(head));
  }

  #resetNow(): DashboardStreamEnvelope {
    return DashboardStreamEnvelopeSchema.parse({
      type: "reset-required",
      reason: "cursor-expired",
      cursor: this.#deps.currentCursor(),
    });
  }

  push(entry: OutboxEntry): void {
    const phase = this.#phase;
    switch (phase.state) {
      case "closed":
      case "reset-pending":
        this.release([entry]);
        return;
      case "open": {
        const waitAt = this.#handedRunPanel && entry.kind === "ready" && entry.envelope.type === "run-notes"
          ? phase.outbox.findIndex(queued => !entryReady(queued)) : -1;
        if (waitAt !== -1 && waitAt < this.#held) this.#held += 1;
        const outbox = waitAt === -1 ? [...phase.outbox, entry]
          : [...phase.outbox.slice(0, waitAt), entry, ...phase.outbox.slice(waitAt)];
        if (outbox.length - this.#held > this.#deps.maxPending) {
          this.#overflow(phase, outbox);
          return;
        }
        this.replace(outbox);
        this.deliver();
        return;
      }
      default: {
        const unexpected: never = phase;
        throw new Error(`dashboard stream subscriber phase is not a known state: ${JSON.stringify(unexpected)}`);
      }
    }
  }

  #overflow(phase: Extract<SubscriberQueue, { state: "open" }>, outbox: readonly OutboxEntry[]): void {
    this.release(outbox);
    this.#handedSyncRows.clear();
    this.#handedBasis = undefined;
    this.#handedRunPanel = false;
    this.#held = 0;
    if (phase.waiter === undefined) {
      this.#phase = { state: "reset-pending" };
      return;
    }
    this.#phase = { state: "open", outbox: [] };
    phase.waiter(this.#resetNow());
  }

  read(): Promise<DashboardStreamEnvelope | undefined> {
    const phase = this.#phase;
    switch (phase.state) {
      case "closed":
        return Promise.resolve(undefined);
      case "reset-pending":
        this.#phase = { state: "open", outbox: [] };
        return Promise.resolve(this.#resetNow());
      case "open": {
        if (phase.waiter !== undefined) {
          return Promise.reject(new Error("dashboard stream connection already has an outstanding next(); one consumer, one demand at a time"));
        }
        const [head, ...rest] = phase.outbox;
        if (head !== undefined && entryReady(head)) {
          this.#phase = { state: "open", outbox: rest };
          return Promise.resolve(this.#handOut(head));
        }
        return new Promise<DashboardStreamEnvelope | undefined>((resolve) => {
          this.#phase = { state: "open", outbox: phase.outbox, waiter: resolve };
        });
      }
      default: {
        const unexpected: never = phase;
        return Promise.reject(new Error(`dashboard stream subscriber phase is not a known state: ${JSON.stringify(unexpected)}`));
      }
    }
  }
}

export class StreamReplay {
  readonly #retention: number;
  #retained: RetainedEntry[] = [];
  #evictedThrough = 0;

  constructor(retention: number) {
    this.#retention = retention;
  }

  retain(entry: RetainedEntry): void {
    this.#retained.push(entry);
    while (this.#retained.length > this.#retention) {
      const evicted = this.#retained.shift();
      if (evicted !== undefined) this.#evictedThrough = evicted.cursorNumber;
    }
  }

  reset(): void {
    this.#retained = [];
    this.#evictedThrough = 0;
  }

  after(presented: number): readonly RetainedEntry[] | undefined {
    return presented < this.#evictedThrough ? undefined : this.#retained.filter(entry => entry.cursorNumber > presented);
  }
}
