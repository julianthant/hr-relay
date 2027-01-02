import type { InboxPosition } from "./stream-sync-rows.js";
import type { z } from "zod";
import type { DashboardStreamEnvelope, StreamRow } from "../../../../models/dashboard/subscription.js";
import type { ProjectionCursorSchema, RunId } from "../../../../rules/identity/ids.js";
import type { RunQueueProjectionChange } from "../../../runs/projections/run-queue-projection.js";
import type { FramedDay, SnapshotEnvelope } from "./stream-snapshot-envelope.js";
import { StreamDelivery, resetNow } from "./stream-delivery.js";
export { StreamReplay, cursorNumber, type RetainedEntry } from "./stream-replay.js";

export type ProjectionCursor = z.infer<typeof ProjectionCursorSchema>;
export type ChangeEnvelope = Extract<DashboardStreamEnvelope, { type: "change" }>;
export type RunPanelRow = Extract<StreamRow, { model: "run-panel" }>;
export type SyncRowModel = Exclude<StreamRow, { model: "run-panel" }>["model"];

export type PublicationEnvelope = Extract<DashboardStreamEnvelope, { type: "notification-publication" }>;
export type UnstampedPublication = Omit<PublicationEnvelope, "day">;
export type UnstampedChange = Omit<ChangeEnvelope, "after" | "rows">;
type StatusCandidate = NonNullable<Extract<RunQueueProjectionChange, { kind: "snapshot" }>["statusCandidate"]>;
export interface SnapshotRequest {
  readonly day: string;
  readonly origin: "handoff" | "change";
  readonly omitMonthCounts?: true;
  recordsDay: boolean;
  statusCandidate: (StatusCandidate & { cursor: ProjectionCursor }) | undefined;
  readonly subscribers: Set<StreamOutbox>;
  readonly controller: AbortController;
  attempts: number;
  publications?: { cursor: number; position: InboxPosition | undefined };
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

function entryReady(entry: OutboxEntry): boolean {
  if (entry.kind === "pending-snapshot") return false;
  return entry.kind === "ready" || entry.sync.every(read => read.settled) && entry.reads.every(read => read.settled);
}

interface StreamOutboxDeps {
  readonly maxPending: number;
  readonly currentCursor: () => ProjectionCursor;
  readonly noteSyncRow: (subscriber: StreamOutbox, row: Exclude<StreamRow, RunPanelRow>) => void;
}

export class StreamOutbox {
  readonly day: string;
  readonly run: RunId | undefined;
  readonly monthCountRead = new AbortController();
  readonly #deps: StreamOutboxDeps;
  #phase: SubscriberQueue = { state: "open", outbox: [] };
  readonly #delivery: StreamDelivery;
  rebuilding = false;
  framed?: PromiseWithResolvers<void>;

  constructor(day: string, run: RunId | undefined, deps: StreamOutboxDeps) {
    this.day = day;
    this.run = run;
    this.#deps = deps;
    this.#delivery = new StreamDelivery(deps.currentCursor());
  }

  get isOpen(): boolean { return this.#phase.state === "open"; }
  get isClosed(): boolean { return this.#phase.state === "closed"; }

  get entries(): readonly OutboxEntry[] | undefined { return this.#phase.state === "open" ? this.#phase.outbox : undefined; }

  replay(cursor: ProjectionCursor, entries: readonly OutboxEntry[]): void {
    this.#delivery.cursor = cursor;
    this.#phase = { state: "open", outbox: entries };
    this.#delivery.held.clear();
    for (const entry of entries) this.#delivery.held.add(entry);
  }

  drainInitial(initial: DashboardStreamEnvelope[]): void {
    const phase = this.#phase;
    if (phase.state !== "open") return;
    let ready = 0;
    for (const entry of phase.outbox) {
      if (this.rebuilding || ready === this.#deps.maxPending || !entryReady(entry)) break;
      initial.push(this.#delivery.handOut(entry, this, this.#deps.noteSyncRow));
      ready += 1;
    }
    this.#phase = { state: "open", outbox: phase.outbox.slice(ready) };
  }

  close(): void {
    const phase = this.#phase;
    this.#phase = { state: "closed" };
    this.monthCountRead.abort();
    this.#delivery.clearRows();
    if (phase.state === "open") {
      this.release(phase.outbox);
      phase.waiter?.(undefined);
    }
  }

  reset(envelope: Extract<DashboardStreamEnvelope, { type: "reset-required" }>): void {
    this.monthCountRead.abort();
    if (envelope.reason === "generation-changed" && this.#phase.state === "reset-pending") this.#phase = { state: "open", outbox: [] };
    const entries = this.entries;
    if (entries === undefined) return;
    this.release(entries);
    if (envelope.reason === "generation-changed") this.#delivery.hasRunPanel = false;
    this.#delivery.held.clear();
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

  deliver(): void {
    const phase = this.#phase;
    if (this.rebuilding || phase.state !== "open" || phase.waiter === undefined) return;
    const [head, ...rest] = phase.outbox;
    if (head === undefined || !entryReady(head)) return;
    this.#phase = { state: "open", outbox: rest };
    phase.waiter(this.#delivery.handOut(head, this, this.#deps.noteSyncRow));
  }

  push(entry: OutboxEntry): void {
    const phase = this.#phase;
    switch (phase.state) {
      case "closed":
      case "reset-pending":
        this.release([entry]);
        return;
      case "open": {
        const waitAt = this.#delivery.hasRunPanel && entry.kind === "ready" && entry.envelope.type === "run-notes"
          ? phase.outbox.findIndex(queued => !entryReady(queued)) : -1;
        const outbox = waitAt === -1 ? [...phase.outbox, entry]
          : [...phase.outbox.slice(0, waitAt), entry, ...phase.outbox.slice(waitAt)];
        const superseded = this.#delivery.supersededStatus(phase.outbox, entry);
        if (superseded !== -1) this.release(outbox.splice(superseded, 1));
        if (outbox.length - this.#delivery.held.size > this.#deps.maxPending) {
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
    this.monthCountRead.abort();
    this.release(outbox);
    this.#delivery.reset();
    this.#delivery.held.clear();
    if (this.rebuilding) return this.replace([]);
    if (phase.waiter === undefined) {
      this.#phase = { state: "reset-pending" };
      return;
    }
    this.#phase = { state: "open", outbox: [] };
    phase.waiter(resetNow(this.#deps.currentCursor()));
  }

  read(): Promise<DashboardStreamEnvelope | undefined> {
    const phase = this.#phase;
    switch (phase.state) {
      case "closed":
        return Promise.resolve(undefined);
      case "reset-pending":
        this.#phase = { state: "open", outbox: [] };
        return this.rebuilding ? this.read() : Promise.resolve(resetNow(this.#deps.currentCursor()));
      case "open": {
        if (phase.waiter !== undefined) {
          return Promise.reject(new Error("dashboard stream connection already has an outstanding next(); one consumer, one demand at a time"));
        }
        const [head, ...rest] = phase.outbox;
        if (!this.rebuilding && head !== undefined && entryReady(head)) {
          this.#phase = { state: "open", outbox: rest };
          return Promise.resolve(this.#delivery.handOut(head, this, this.#deps.noteSyncRow));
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
