import { DashboardStreamEnvelopeSchema } from "../../../../models/dashboard/subscription.js";
import { ProjectionCursorSchema } from "../../../../rules/identity/ids.js";
import { DashboardSnapshotOvertakenError } from "../../../runs/commands/refusals.js";
import { queueRowBasis, type DashboardDayRead, type RunQueueProjection, type RunQueueProjectionChange } from "../../../runs/projections/run-queue-projection.js";
import {
  cursorNumber,
  type FramedDay,
  type OutboxEntry,
  type RowRead,
  type RowsOf,
  type SnapshotRequest,
  type StreamOutbox as Subscriber,
  type UnstampedChange,
} from "./stream-outbox.js";

/** A snapshot read the boundary refuses is asked again this many times in a row; then the connection resubscribes. */
const SNAPSHOT_ATTEMPTS = 3;

export type SnapshotProjection = Pick<RunQueueProjection,
  "requestDashboardDay" | "stampDay" | "foldCursor" | "whenFolded" | "recordPublishedDay" | "position" | "takeCursor">;

interface SnapshotRows extends Pick<RowsOf, "rows" | "sync"> {
  readonly panelReads: (subscriber: Subscriber) => readonly RowRead[];
}

interface StreamSnapshotDeps {
  readonly readRows: (owners: readonly Subscriber[], inboxOwners: readonly Subscriber[]) => SnapshotRows;
  readonly unstamped: (input: Omit<UnstampedChange, "type" | "topic">) => UnstampedChange;
}

export class StreamSnapshots {
  readonly #projection: SnapshotProjection;
  readonly #deps: StreamSnapshotDeps;
  /** Cursors of the newest publication and the newest projection snapshot change; 0 when the generation has none. */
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

  handoff(subscriber: Subscriber): void {
    this.#requestSnapshot(subscriber.day, "handoff", [subscriber]);
  }

  publish(change: Extract<RunQueueProjectionChange, { kind: "snapshot" }>, cursor: number, subscribers: Iterable<Subscriber>): void {
    this.#lastSnapshotChange = cursor;
    // Each day's connections hold one place; what is published while the read answers queues behind it.
    const byDay = new Map<string, Subscriber[]>();
    for (const subscriber of subscribers) {
      if (!subscriber.isOpen) continue;
      const list = byDay.get(subscriber.day);
      if (list === undefined) byDay.set(subscriber.day, [subscriber]);
      else list.push(subscriber);
    }
    for (const [day, owners] of byDay) {
      const candidate = change.statusCandidate;
      this.#requestSnapshot(day, "change", owners, candidate?.day === day ? { ...candidate, cursor: change.cursor } : undefined);
    }
  }

  /**
   * Asks for one day's snapshot for these connections. Each holds one place in its outbox for it; a connection that
   * already holds one keeps that place and its read, which settles only at a baseline that covers this ask.
   */
  #requestSnapshot(day: string, origin: SnapshotRequest["origin"], subscribers: readonly Subscriber[], statusCandidate?: SnapshotRequest["statusCandidate"]): void {
    const request: SnapshotRequest = { day, origin, recordsDay: origin === "change", statusCandidate,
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

  /** One read at this dispatch; a projection that builds the day itself answers in this turn. */
  #dispatchSnapshot(request: SnapshotRequest, propagateChangeFailure = false): void {
    if (request.subscribers.size === 0) return;
    request.attempts += 1;
    let read: DashboardDayRead | Promise<DashboardDayRead>;
    try {
      read = this.#projection.requestDashboardDay(request.day, { signal: request.controller.signal,
        ...(request.origin === "handoff" ? { initialSnapshot: true } : {}) });
    } catch (error) {
      // A day built here fails in the turn that drove the change: its connections resubscribe and the failure reaches that caller.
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

  /**
   * Frames a lane day for every connection still holding a place for it, in one turn. Its baseline is the cursor main's
   * fold names for the day's position, or the dispatch cursor if main had already folded it. Changes queued behind the place
   * at or below the baseline are in the day and are dropped; every other entry stays, in cursor order.
   */
  #settleSnapshot(request: SnapshotRequest, read: DashboardDayRead): void {
    if (request.subscribers.size === 0) return;
    // A generation change already reset these connections; a process-facts change makes the day stale.
    if (!read.current()) { this.#retrySnapshot(request); return; }
    const position = read.facts.position;
    if (!read.foldedHere && this.#projection.position() < position) {
      // A wait ends early only when every connection gave up its place, which aborts it.
      void this.#projection.whenFolded(position, request.controller.signal).then(() => { this.#settleSnapshot(request, read); })
        .catch((error: unknown) => { if (!request.controller.signal.aborted) this.#snapshotFailed(request, error); });
      return;
    }
    const baseline = this.#baseline(read, request.origin);
    if (baseline === undefined) { this.#retrySnapshot(request); return; }
    const inboxOwners = new Set<Subscriber>();
    for (const subscriber of request.subscribers) {
      const entries = subscriber.entries;
      if (entries === undefined) continue;
      const place = entries.findIndex(entry => entry.kind === "pending-snapshot" && entry.request === request);
      const behind = entries.slice(place + 1);
      // A day change above the baseline at or below the day's position may already be in it: the boundary is unproved.
      const unproved = behind.some(entry => entry.kind === "change" && entry.change.day !== undefined
        && (cursorNumber(entry.change.cursor) ?? 0) > baseline && entry.change.position <= position);
      if (unproved) { this.#retrySnapshot(request); return; }
      if (request.origin === "handoff" || behind.some(entry => entry.kind === "change" && (cursorNumber(entry.change.cursor) ?? 0) <= baseline
        && (entry.rows.some(row => row.model === "notification-list") || entry.sync.some(read => read.model === "notification-list")))) {
        inboxOwners.add(subscriber);
      }
    }
    let frame: FramedDay;
    try {
      const cursor = ProjectionCursorSchema.parse(`pc:${String(baseline)}`);
      const built = read.wire !== undefined && read.wire.snapshotCursor === cursor && read.wire.projectionGeneration === read.generation ? read.wire : undefined;
      const { patchBasis } = read.facts;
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
      frame = { cursor, position, payloadJson: this.#projection.stampDay(request.day, read, baseline), payload: built, patchBasis, statusPatch };
    } catch (error) {
      this.#snapshotFailed(request, error);
      return;
    }
    if (request.recordsDay) this.#projection.recordPublishedDay(request.day, read.facts.surfaces);
    const owners = [...request.subscribers];
    request.subscribers.clear();
    const syncRows = this.#deps.readRows(owners, [...inboxOwners]);
    for (const subscriber of owners) {
      const entries = subscriber.entries;
      if (entries === undefined) continue;
      const place = entries.findIndex(entry => entry.kind === "pending-snapshot" && entry.request === request);
      const behind = entries.slice(place + 1).filter(entry => {
        if (entry.kind !== "change" || (cursorNumber(entry.change.cursor) ?? 0) > baseline) return true;
        subscriber.release([entry]);
        return false;
      });
      const includesInbox = inboxOwners.has(subscriber);
      const snapshot: OutboxEntry = { kind: "snapshot", frame,
        rows: includesInbox ? syncRows.rows : syncRows.rows.filter(row => row.model !== "notification-list"),
        sync: includesInbox ? syncRows.sync : syncRows.sync.filter(read => read.model !== "notification-list"),
        reads: syncRows.panelReads(subscriber) };
      subscriber.replace([...entries.slice(0, place), snapshot, ...behind]);
      subscriber.framed?.resolve();
      subscriber.deliver();
    }
  }

  /**
   * A fresh handoff reads the inbox at a baseline that includes publications it skipped while framing.
   */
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

  /**
   * Asks again, at most SNAPSHOT_ATTEMPTS times in a row. Then a handoff's connect is refused by name, so its client asks
   * again only after its reconnect delay; a connection already streaming resubscribes.
   */
  #retrySnapshot(request: SnapshotRequest): void {
    if (request.attempts < SNAPSHOT_ATTEMPTS) { this.#dispatchSnapshot(request); return; }
    if (request.origin === "handoff") { this.#snapshotFailed(request, new DashboardSnapshotOvertakenError()); return; }
    this.#snapshotGap(request);
  }

  #snapshotFailed(request: SnapshotRequest, error: unknown): void {
    if (request.subscribers.size === 0) return;
    const failure = error instanceof Error ? error : new Error("dashboard-stream-snapshot-failed", { cause: error });
    // A handoff fails its connect; a connection already streaming resubscribes.
    for (const subscriber of request.subscribers) if (subscriber.framed !== undefined) subscriber.framed.reject(failure);
    if (request.origin === "handoff") { request.subscribers.clear(); return; }
    this.#retrySnapshot(request);
  }

  #snapshotGap(request: SnapshotRequest): void {
    const owners = [...request.subscribers].filter(subscriber => subscriber.isOpen);
    request.subscribers.clear();
    if (owners.length === 0) return;
    // The connection resubscribes; its reconnect records the boundary as a gap, as any resume across a snapshot does.
    const reset = DashboardStreamEnvelopeSchema.parse({ type: "reset-required", reason: "cursor-expired", cursor: this.#projection.takeCursor() });
    if (reset.type !== "reset-required") throw new Error("dashboard stream reset parsed as another envelope");
    for (const subscriber of owners) {
      if (!subscriber.isOpen) continue;
      subscriber.reset(reset);
      subscriber.framed?.resolve();
    }
  }
}
