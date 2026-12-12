import { DashboardStreamEnvelopeSchema } from "../../../../models/dashboard/subscription.js";
import { ProjectionCursorSchema } from "../../../../rules/identity/ids.js";
import { DashboardSnapshotOvertakenError } from "../../../runs/commands/refusals.js";
import { queueRowBasis, type DashboardDayRead, type RunQueueProjection, type RunQueueProjectionChange } from "../../../runs/projections/run-queue-projection.js";
import {
  cursorNumber,
  type OutboxEntry,
  type RowRead,
  type RowsOf,
  type SnapshotRequest,
  type StreamOutbox as Subscriber,
  type SyncRead,
  type UnstampedChange,
} from "./stream-outbox.js";
import type { FramedDay } from "./stream-snapshot-envelope.js";

const SNAPSHOT_ATTEMPTS = 3;

export type SnapshotProjection = Pick<RunQueueProjection,
  "requestDashboardDay" | "stampDay" | "foldCursor" | "whenFolded" | "recordPublishedDay" | "position" | "takeCursor" | "generation">;

interface SnapshotRows extends Pick<RowsOf, "rows" | "sync"> {
  readonly panelReads: (subscriber: Subscriber) => readonly RowRead[];
}

interface StreamSnapshotDeps {
  readonly readRows: (owners: readonly Subscriber[], inboxOwners: readonly Subscriber[]) => SnapshotRows;
  readonly unstamped: (input: Omit<UnstampedChange, "type" | "topic">) => UnstampedChange;
  readonly change: () => UnstampedChange;
}

export class StreamSnapshots {
  readonly #projection: SnapshotProjection;
  readonly #deps: StreamSnapshotDeps;
  #lastPublication = 0;
  #lastSnapshotChange = 0;

  constructor(projection: SnapshotProjection, deps: StreamSnapshotDeps) {
    this.#projection = projection;
    this.#deps = deps;
  }

  notePublication(cursor: number): void {
    this.#lastPublication = cursor;
  }

  reset(): void {
    this.#lastPublication = 0;
    this.#lastSnapshotChange = 0;
  }

  handoff(subscriber: Subscriber, omitMonthCounts?: true): void {
    this.#requestSnapshot(subscriber.day, "handoff", [subscriber], omitMonthCounts === true ? { omitMonthCounts } : {});
  }

  publish(change: Extract<RunQueueProjectionChange, { kind: "snapshot" }>, cursor: number, subscribers: Iterable<Subscriber>): void {
    this.#lastSnapshotChange = cursor;
    const byDay = new Map<string, Subscriber[]>();
    for (const subscriber of subscribers) {
      if (!subscriber.isOpen) continue;
      const list = byDay.get(subscriber.day);
      if (list === undefined) byDay.set(subscriber.day, [subscriber]);
      else list.push(subscriber);
    }
    for (const [day, owners] of byDay) {
      const candidate = change.statusCandidate;
      this.#requestSnapshot(day, "change", owners, { statusCandidate: candidate?.day === day ? { ...candidate, cursor: change.cursor } : undefined });
    }
  }

  #requestSnapshot(day: string, origin: SnapshotRequest["origin"], subscribers: readonly Subscriber[],
    options: Readonly<{ omitMonthCounts?: true; statusCandidate?: SnapshotRequest["statusCandidate"] }>): void {
    const request: SnapshotRequest = { day, origin, recordsDay: origin === "change", statusCandidate: undefined, ...options,
      subscribers: new Set(), controller: new AbortController(), attempts: 0 };
    for (const subscriber of subscribers) {
      const entries = subscriber.entries;
      if (entries === undefined) continue;
      const held = entries.find(entry => entry.kind === "pending-snapshot");
      if (held !== undefined) {
        if (origin === "change") {
          held.request.recordsDay = true;
          held.request.statusCandidate = undefined;
        }
        continue;
      }
      request.subscribers.add(subscriber);
      subscriber.push({ kind: "pending-snapshot", request });
    }
    this.#dispatchSnapshot(request, true);
  }

  #dispatchSnapshot(request: SnapshotRequest, propagateChangeFailure = false): void {
    if (request.subscribers.size === 0) return;
    request.attempts += 1;
    let read: DashboardDayRead | Promise<DashboardDayRead>;
    try {
      read = this.#projection.requestDashboardDay(request.day, { signal: request.controller.signal,
        ...(request.origin === "handoff" ? { initialSnapshot: true } : {}),
        ...(request.omitMonthCounts === true ? { omitMonthCounts: true } : {}) });
    } catch (error) {
      if (request.origin === "change") {
        this.#snapshotGap(request);
        if (propagateChangeFailure) throw error;
      } else this.#snapshotFailed(request, error);
      return;
    }
    if (read instanceof Promise) void read.then(answered => { this.#settleSnapshot(request, answered); })
      .catch((error: unknown) => { this.#snapshotFailed(request, error); });
    else this.#settleSnapshot(request, read);
  }

  #settleSnapshot(request: SnapshotRequest, read: DashboardDayRead): void {
    if (request.subscribers.size === 0) return;
    if (!read.current()) { this.#retrySnapshot(request); return; }
    const position = read.facts.position;
    if (!read.foldedHere && this.#projection.position() < position) {
      void this.#projection.whenFolded(position, request.controller.signal).then(() => { this.#settleSnapshot(request, read); })
        .catch((error: unknown) => { if (!request.controller.signal.aborted) this.#snapshotFailed(request, error); });
      return;
    }
    const baseline = this.#baseline(read, request.origin);
    if (baseline === undefined) { this.#retrySnapshot(request); return; }
    const inboxOwners = snapshotInboxOwners(request, position, baseline);
    if (inboxOwners === undefined) { this.#retrySnapshot(request); return; }
    let frame: FramedDay;
    try {
      frame = this.#buildFrame(request, read, baseline, position);
    } catch (error) {
      this.#snapshotFailed(request, error);
      return;
    }
    if (request.recordsDay) this.#projection.recordPublishedDay(request.day, read.facts.surfaces);
    const owners = [...request.subscribers];
    request.subscribers.clear();
    const syncRows = this.#deps.readRows(owners, [...inboxOwners]);
    let laterChange: UnstampedChange | undefined;
    const later = (): UnstampedChange => laterChange ??= this.#deps.change();
    for (const subscriber of owners) this.#handOutFrame(request, subscriber, { frame, baseline, syncRows, later, includesInbox: inboxOwners.has(subscriber) });
  }

  #buildFrame(request: SnapshotRequest, read: DashboardDayRead, baseline: number, position: number): FramedDay {
    const cursor = ProjectionCursorSchema.parse(`pc:${String(baseline)}`);
    const built = read.wire !== undefined && read.wire.snapshotCursor === cursor && read.wire.projectionGeneration === read.generation ? read.wire : undefined;
    const { patchBasis } = read.facts;
    if (request.omitMonthCounts === true && patchBasis?.counts.monthCounts.length !== 0) {
      throw new Error("dashboard stream pending snapshot must omit month counts");
    }
    const candidate = request.statusCandidate;
    let statusPatch: UnstampedChange | undefined;
    if (candidate?.cursor === cursor && patchBasis !== undefined) {
      const replacement = candidate.replacement;
      const { runId, rowRevision, fingerprint } = queueRowBasis(replacement);
      if (patchBasis.rows.some(row => row.runId === runId && row.fingerprint === fingerprint)) {
        statusPatch = this.#deps.unstamped({ cursor, position, day: { operation: "replace-queue-surface",
          target: { runId, rowRevision }, replacement, counts: patchBasis.counts } });
      }
    }
    return { cursor, position, payloadJson: this.#projection.stampDay(request.day, read, baseline), payload: built,
      patchBasis: request.omitMonthCounts === true ? undefined : patchBasis, statusPatch,
      ...(request.omitMonthCounts === true ? { monthCountsPending: true } : {}) };
  }

  #handOutFrame(request: SnapshotRequest, subscriber: Subscriber, framed: Readonly<{ frame: FramedDay; baseline: number; syncRows: SnapshotRows;
    later: () => UnstampedChange; includesInbox: boolean }>): void {
    const entries = subscriber.entries;
    if (entries === undefined) return;
    const { frame, baseline, syncRows, later, includesInbox } = framed;
    const place = entries.findIndex(entry => entry.kind === "pending-snapshot" && entry.request === request);
    const behind = entries.slice(place + 1).filter(entry => {
      if (entry.kind !== "change" || (cursorNumber(entry.change.cursor) ?? 0) > baseline) return true;
      subscriber.release([entry]);
      return false;
    });
    const queuedBehind = new Set(behind.flatMap(entry => entry.kind === "change" ? entry.sync.filter(read => !read.settled).map(read => read.model) : []));
    const owned = syncRows.sync.filter(read => read.model !== "notification-list" || includesInbox);
    const inSnapshot = (read: SyncRead): boolean => read.settled || read.model === "settings" && request.origin === "change"
      || read.model === "notification-status" && queuedBehind.has(read.model);
    const snapshot: OutboxEntry = { kind: "snapshot", frame,
      rows: includesInbox ? syncRows.rows : syncRows.rows.filter(row => row.model !== "notification-list"),
      sync: owned.filter(inSnapshot),
      reads: syncRows.panelReads(subscriber) };
    const pending = owned.filter(read => !inSnapshot(read));
    subscriber.replace([...entries.slice(0, place), snapshot, ...behind]);
    subscriber.framed?.resolve();
    if (pending.length === 0) subscriber.deliver();
    else subscriber.push({ kind: "change", change: later(), rows: [], sync: pending, reads: [] });
  }

  #baseline(read: DashboardDayRead, origin: SnapshotRequest["origin"]): number | undefined {
    if (origin === "handoff" && this.#lastPublication > read.dispatchCursor) return undefined;
    let baseline = read.dispatchCursor;
    if (!read.foldedHere) {
      const fold = this.#projection.foldCursor(read.facts.position);
      if (fold.state !== "at") return undefined;
      baseline = Math.max(fold.cursor, baseline);
    }
    return baseline < this.#lastSnapshotChange ? undefined : baseline;
  }

  #retrySnapshot(request: SnapshotRequest): void {
    if (request.attempts < SNAPSHOT_ATTEMPTS) { this.#dispatchSnapshot(request); return; }
    if (request.origin === "handoff") { this.#snapshotFailed(request, new DashboardSnapshotOvertakenError()); return; }
    this.#snapshotGap(request);
  }

  #snapshotFailed(request: SnapshotRequest, error: unknown): void {
    if (request.subscribers.size === 0) return;
    const failure = error instanceof Error ? error : new Error("dashboard-stream-snapshot-failed", { cause: error });
    for (const subscriber of request.subscribers) if (subscriber.framed !== undefined) subscriber.framed.reject(failure);
    if (request.origin === "handoff") { request.subscribers.clear(); return; }
    this.#retrySnapshot(request);
  }

  #snapshotGap(request: SnapshotRequest): void {
    const owners = [...request.subscribers].filter(subscriber => subscriber.isOpen);
    request.subscribers.clear();
    if (owners.length === 0) return;
    const reset = DashboardStreamEnvelopeSchema.parse({ type: "reset-required", reason: "cursor-expired", cursor: this.#projection.takeCursor() });
    if (reset.type !== "reset-required") throw new Error("dashboard stream reset parsed as another envelope");
    for (const subscriber of owners) {
      if (!subscriber.isOpen) continue;
      subscriber.reset(reset);
      subscriber.framed?.resolve();
    }
  }
}

function snapshotInboxOwners(request: SnapshotRequest, position: number, baseline: number): Set<Subscriber> | undefined {
  const inboxOwners = new Set<Subscriber>();
  for (const subscriber of request.subscribers) {
    const entries = subscriber.entries;
    if (entries === undefined) continue;
    const place = entries.findIndex(entry => entry.kind === "pending-snapshot" && entry.request === request);
    const behind = entries.slice(place + 1);
    const unproved = behind.some(entry => entry.kind === "change" && entry.change.day !== undefined
      && entry.change.day.operation !== "advance-queue-revision"
      && (cursorNumber(entry.change.cursor) ?? 0) > baseline && entry.change.position <= position);
    if (unproved) return undefined;
    if (request.origin === "handoff" || behind.some(entry => entry.kind === "change" && (cursorNumber(entry.change.cursor) ?? 0) <= baseline
      && (entry.rows.some(row => row.model === "notification-list") || entry.sync.some(read => read.model === "notification-list")))) {
      inboxOwners.add(subscriber);
    }
  }
  return inboxOwners;
}
