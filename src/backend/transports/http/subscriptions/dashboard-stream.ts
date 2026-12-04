// A resumed stream replays the retained shared changes above its cursor; otherwise it is answered with a snapshot.
// Row values are read per key in envelope order; each connection's outbox hands out in cursor order.
// Publications are retained at their own cursors and replayed on resume, after `health: live`.
// A snapshot is read on the navigation lane: the connection's outbox holds its place, and every change made after the
// read was asked queues behind it until main frames the lane's day at the baseline cursor its fold names. A snapshot framed
// at a cursor includes the inbox through that cursor on handoff. A live snapshot replaces an inbox update it absorbs.
import { z } from "zod";
import {
  DashboardStreamEnvelopeSchema,
  type DashboardStreamEnvelope,
  type NotificationPublicationWire,
} from "../../../../models/dashboard/subscription.js";
import { ProjectionGenerationSchema } from "../../../../models/dashboard/primitives.js";
import type { RunQueueProjectionChange } from "../../../runs/projections/run-queue-projection.js";
import { FingerprintSchema, LOCAL_OPERATOR_ACTOR_ID, ProjectionCursorSchema, type RunId } from "../../../../rules/identity/ids.js";
import type { NotificationInbox, NotificationPublication } from "../../../runs/notifications/inbox.js";
import type { NotificationTarget } from "../../../../models/notifications/notification-target.js";
import type { NotificationWire } from "../../../../models/dashboard/notification-wire.js";
import type { BackfillGapNotifier } from "../../../runs/notifications/backfill-gap.js";
import { systemClock, type Clock } from "../../../../rules/time/clock.js";
import {
  cursorNumber,
  StreamOutbox as Subscriber,
  StreamReplay,
  type ChangeEnvelope,
  type OutboxEntry,
  type ProjectionCursor,
  type PublicationEnvelope,
  type RetainedEntry,
  type UnstampedChange,
  type UnstampedPublication,
} from "./stream-outbox.js";
import { StreamSnapshots, type SnapshotProjection } from "./stream-snapshot.js";
import { StreamRunPanels, type DashboardStreamRunPanels, type StreamRowContext } from "./stream-run-panel.js";
import { StreamSyncRows, type StreamSyncRowSources } from "./stream-sync-rows.js";

export { framedEnvelopeText } from "./stream-outbox.js";
export type { DashboardStreamRunPanels } from "./stream-run-panel.js";

export interface DashboardStreamConnection {
  /** Envelopes to deliver immediately, in order, before any live envelope. */
  readonly initial: readonly DashboardStreamEnvelope[];
  // Only one next call may be outstanding; concurrent reads refuse rather than aliasing envelopes.
  next(): Promise<DashboardStreamEnvelope | undefined>;
  /** Envelopes queued and not yet handed out — bounded by the hub's `maxPending`. */
  readonly pending: number;
  close(): void;
}

/** The projection methods the hub reads. A test supplies a script; production passes `RunQueueProjection`. */
interface DashboardStreamProjection extends SnapshotProjection {
  onChange(listener: (change: RunQueueProjectionChange) => void): () => void;
  health(): { readonly state: "live" | "degraded" };
  generation(): number;
  cursor(): ChangeEnvelope["cursor"];
  descriptorSetHash(): string;
}

export interface DashboardStreamHubDeps extends StreamSyncRowSources {
  readonly projection: DashboardStreamProjection;
  readonly notificationPublications?: {
    readonly subscribe: NotificationInbox["onPublication"];
    /** The arrival's wire and its row as `GET /notifications` lists it, read in one snapshot. */
    readonly project: (publication: NotificationPublication) => { readonly publication: NotificationPublicationWire; readonly listed: NotificationWire };
    /** What `GET /notifications/{id}/target` answers for the publication's row; a throw is sent as a refusal. */
    readonly target: (publication: NotificationPublication) => NotificationTarget;
  };
  readonly backfillGaps: Pick<BackfillGapNotifier, "detected">;
  /** Serves `run:<id>` topics; a hub without it refuses them. */
  readonly runPanels?: DashboardStreamRunPanels;
  /** Retained envelope count for cursor resume. */
  readonly retention?: number;
  /** Per-subscriber pending bound before a loud reset. */
  readonly maxPending?: number;
  /** Runs `task` after `delayMs` and answers its cancel; row read deadlines and retries use it. */
  readonly schedule?: NonNullable<StreamRowContext["schedule"]>;
  /** Its monotonic time decides a read that settles past its deadline, even before the deadline timer runs. */
  readonly clock?: Pick<Clock, "monotonicMs">;
}

type ResumeDecision =
  | { readonly state: "resumable"; readonly presentedCursor: ProjectionCursor; readonly replay: readonly RetainedEntry[] }
  | { readonly state: "gap"; readonly reason: "cursor-expired" | "snapshot-boundary" }
  | { readonly state: "fresh" };

function publicationFor(publication: UnstampedPublication, day: string): PublicationEnvelope {
  const envelope = DashboardStreamEnvelopeSchema.parse({ ...publication, day });
  if (envelope.type !== "notification-publication") throw new Error("dashboard stream publication parsed as another envelope");
  return envelope;
}

export class DashboardStreamHub {
  readonly #projection: DashboardStreamProjection;
  readonly #replay: StreamReplay;
  readonly #snapshots: StreamSnapshots;
  readonly #maxPending: number;
  readonly #backfillGaps: Pick<BackfillGapNotifier, "detected">;
  readonly #runPanels: StreamRunPanels;
  readonly #syncRows: StreamSyncRows;
  readonly #subscribers = new Set<Subscriber>();
  #disposeProjection: () => void;
  readonly #disposeNotes?: () => void;
  #disposePublications?: () => void;
  #sourcesDisposed = false;

  constructor(deps: DashboardStreamHubDeps) {
    this.#projection = deps.projection;
    this.#replay = new StreamReplay(z.number().int().positive().parse(deps.retention ?? 256));
    this.#maxPending = z.number().int().positive().parse(deps.maxPending ?? 64);
    this.#backfillGaps = deps.backfillGaps;
    const runPanels = deps.runPanels;
    const rows: StreamRowContext = {
      subscribers: this.#subscribers,
      schedule: deps.schedule,
      clock: deps.clock ?? systemClock,
      change: position => this.#unstamped({ cursor: this.#projection.takeCursor(), position: position ?? this.#projection.position() }),
    };
    this.#runPanels = new StreamRunPanels(runPanels, this.#projection, rows);
    this.#syncRows = new StreamSyncRows(rows);
    this.#snapshots = new StreamSnapshots(this.#projection, {
      readRows: (owners, inboxOwners) => {
        const panelReads = this.#runPanels.readsFor(owners);
        return { ...this.#syncRows.readFor(owners, inboxOwners), panelReads };
      },
      unstamped: input => this.#unstamped(input),
    });
    this.#disposeProjection = deps.projection.onChange((change) => this.#onProjectionChange(change));
    this.#disposeNotes = this.#runPanels.subscribeNotes();
    const publications = deps.notificationPublications;
    this.#disposePublications = publications?.subscribe(publication => {
      if (publication.notification.actorId !== LOCAL_OPERATOR_ACTOR_ID) return;
      const { publication: wire, listed } = publications.project(publication);
      if (wire.sourceId !== publication.sourceId || wire.actorId !== publication.notification.actorId
        || wire.notification.notificationId !== publication.notification.notificationId) throw new Error("NOTIFICATION_PUBLICATION_IDENTITY_MISMATCH");
      let target: NotificationTarget;
      try {
        target = publications.target(publication);
      } catch {
        target = { kind: "refused", reason: "target-unavailable" };
      }
      this.#publish({ wire, listed, target });
      deps.notificationList?.notePublication?.(listed);
    });
    this.#syncRows.subscribe(deps);
  }

  /**
   * A publication takes its cursor at once and is retained once. A fresh handoff takes its inbox from the list;
   * a connection already open receives arrivals even while a queue snapshot is being read.
   */
  #publish({ wire, listed, target }: Readonly<{ wire: NotificationPublicationWire; listed: NotificationWire; target: NotificationTarget }>): void {
    const cursor = this.#projection.takeCursor();
    const cursorValue = cursorNumber(cursor);
    if (cursorValue === undefined) throw new Error(`projection produced a malformed cursor: ${cursor}`);
    const unstamped: UnstampedPublication = Object.freeze({
      type: "notification-publication", cursor, descriptorHash: FingerprintSchema.parse(this.#projection.descriptorSetHash()),
      projectionGeneration: ProjectionGenerationSchema.parse(this.#projection.generation()), publication: wire, listed, target,
    });
    this.#snapshots.notePublication(cursorValue);
    this.#replay.retain({ cursorNumber: cursorValue, kind: "publication", publication: unstamped });
    for (const subscriber of this.#subscribers) {
      if (subscriber.entries?.some(entry => entry.kind === "pending-snapshot" && entry.request.origin === "handoff")) continue;
      subscriber.push({ kind: "ready", envelope: publicationFor(unstamped, subscriber.day) });
    }
  }

  close(): void {
    this.#disposeProjection();
    this.#disposeNotes?.();
    this.#disposePublications?.();
    this.#syncRows.close();
    this.#sourcesDisposed = true;
    for (const subscriber of this.#subscribers) this.#closeSubscriber(subscriber);
    this.#runPanels.clearRetries();
  }

  get subscriptionsClosed(): boolean {
    return this.#sourcesDisposed && this.#subscribers.size === 0;
  }

  /** Live connections — a diagnostic for tests and the doctor, never a routing input. */
  subscriberCount(): number {
    return this.#subscribers.size;
  }

  #closeSubscriber(subscriber: Subscriber): void {
    subscriber.close();
    this.#subscribers.delete(subscriber);
    this.#syncRows.forget(subscriber);
  }

  #hello(): DashboardStreamEnvelope {
    return DashboardStreamEnvelopeSchema.parse({
      type: "hello",
      wireVersion: 1,
      descriptorHash: this.#projection.descriptorSetHash(),
      projectionGeneration: this.#projection.generation(),
      cursor: this.#projection.cursor(),
    });
  }

  #health(state: "live" | "degraded"): OutboxEntry {
    const envelope = DashboardStreamEnvelopeSchema.parse({ type: "health", state });
    if (envelope.type !== "health") throw new Error("dashboard stream health parsed as another envelope");
    return { kind: "ready", envelope };
  }

  #unstamped(input: Omit<UnstampedChange, "type" | "topic">): UnstampedChange {
    const envelope = DashboardStreamEnvelopeSchema.parse({ type: "change", topic: "dashboard-day", after: input.cursor, ...input, rows: [] });
    if (envelope.type !== "change") throw new Error("dashboard stream change parsed as another envelope");
    const { after: _after, rows: _rows, ...change } = envelope;
    return Object.freeze(change);
  }

  #onProjectionChange(change: RunQueueProjectionChange): void {
    if (change.kind === "generation") {
      const reset = DashboardStreamEnvelopeSchema.parse({
        type: "reset-required",
        reason: "generation-changed",
        cursor: change.cursor,
      });
      if (reset.type !== "reset-required") throw new Error("dashboard stream reset parsed as another envelope");
      this.#replay.reset();
      this.#snapshots.reset();
      this.#runPanels.clearRetries();
      // Nothing frozen under the old generation is handed out after the reset.
      for (const subscriber of this.#subscribers) subscriber.reset(reset);
      return;
    }
    if (change.kind === "runs") {
      this.#runPanels.publishRows(change.runIds, change.position);
      return;
    }
    const cursor = cursorNumber(change.cursor);
    if (cursor === undefined) throw new Error(`projection produced a malformed cursor: ${change.cursor}`);
    if (change.kind === "snapshot") {
      // Status patches formed at handout are specific to the connection's proven day.
      this.#replay.retain({ cursorNumber: cursor, kind: "snapshot" });
      this.#snapshots.publish(change, cursor, this.#subscribers);
      return;
    }
    const unstamped = this.#unstamped({ cursor: change.cursor, position: change.position, day: change.patch });
    this.#replay.retain({ cursorNumber: cursor, kind: "change", day: change.day, change: unstamped });
    const target = change.patch.target.runId;
    const owed = [...this.#subscribers].filter(subscriber => subscriber.day === change.day || subscriber.run === target);
    const readsFor = this.#runPanels.readsFor(owed.filter(subscriber => subscriber.run === target));
    const rowsOnly = owed.some(subscriber => subscriber.day !== change.day)
      ? this.#unstamped({ cursor: change.cursor, position: change.position }) : undefined;
    for (const subscriber of owed) {
      const shared = subscriber.day === change.day ? unstamped : rowsOnly;
      if (shared === undefined) throw new Error("dashboard stream rows-only change was not built for another day's subscriber");
      subscriber.push({ kind: "change", change: shared, rows: [], sync: [], reads: readsFor(subscriber) });
    }
  }

  /** Resumable when the generation matches and every shared entry above the presented cursor is still retained. */
  #resumeDecision(input: Readonly<{ lastEventId?: string; lastProjectionGeneration?: number }>): ResumeDecision {
    if (this.#projection.health().state === "degraded") return { state: "fresh" };
    const presented = input.lastEventId === undefined ? undefined : cursorNumber(input.lastEventId);
    const current = cursorNumber(this.#projection.cursor());
    if (current === undefined) throw new Error(`projection produced a malformed cursor: ${this.#projection.cursor()}`);
    if (input.lastEventId === undefined || presented === undefined || presented > current
      || input.lastProjectionGeneration !== this.#projection.generation()) return { state: "fresh" };
    const replay = this.#replay.after(presented);
    if (replay === undefined) return { state: "gap", reason: "cursor-expired" };
    if (replay.some((entry) => entry.kind === "snapshot")) return { state: "gap", reason: "snapshot-boundary" };
    return { state: "resumable", presentedCursor: ProjectionCursorSchema.parse(input.lastEventId), replay };
  }

  async connect(input: Readonly<{
    day: string;
    /** The open run's `run:<id>` topic; its panel rides the connection's snapshot and changes. */
    run?: RunId;
    lastEventId?: string;
    lastProjectionGeneration?: number;
  }>, signal?: AbortSignal): Promise<DashboardStreamConnection> {
    signal?.throwIfAborted();
    if (this.#sourcesDisposed) throw new Error("dashboard stream hub is closed");
    const day = z.iso.date().parse(input.day);
    if (input.run !== undefined && !this.#runPanels.available) throw new Error("dashboard stream does not serve run topics");
    const decision = this.#resumeDecision(input);
    // A cursor that is not resumable cannot become resumable while the gap is recorded.
    if (decision.state === "gap") {
      await this.#backfillGaps.detected({
        kind: "backfill-gap",
        detector: "server-resume",
        reason: decision.reason,
        topic: "dashboard-day",
        requestedCursor: input.lastEventId,
        currentCursor: this.#projection.cursor(),
        projectionGeneration: this.#projection.generation(),
      });
    }
    return this.#admit(day, input.run, decision.state === "resumable" ? decision : undefined, signal);
  }

  /**
   * The handoff boundary. A resume or a degraded handoff is admitted in one turn. A fresh one is registered and asks for its
   * snapshot in one turn; what is published while the lane answers queues behind the snapshot's place.
   */
  async #admit(day: string, run: RunId | undefined, resume: Extract<ResumeDecision, { state: "resumable" }> | undefined,
    signal?: AbortSignal): Promise<DashboardStreamConnection> {
    signal?.throwIfAborted();
    if (this.#sourcesDisposed) throw new Error("dashboard stream hub is closed");
    const subscriber = new Subscriber(day, run, {
      maxPending: this.#maxPending,
      currentCursor: () => this.#projection.cursor(),
      noteSyncRow: (owner, row) => this.#syncRows.noteHandout(owner, row),
    });
    const hello = this.#hello();
    if (this.#projection.health().state === "degraded") {
      subscriber.replace([this.#health("degraded")]);
    } else if (resume === undefined) {
      // The connection's own cursor; the day is framed at it or at the baseline its lane read names.
      this.#projection.takeCursor();
      const framed = Promise.withResolvers<void>();
      subscriber.framed = framed;
      // Shutdown can stop the projection fold before the HTTP transport drains.
      const abort = () => framed.reject(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        // Registered once the read is asked, in the same turn: a day built here holds what was published while it was built,
        // and everything published after a lane read was asked queues behind its place.
        this.#snapshots.handoff(subscriber);
        this.#subscribers.add(subscriber);
        subscriber.push(this.#health("live"));
        await framed.promise;
      } catch (error) {
        this.#closeSubscriber(subscriber);
        throw error;
      } finally { signal?.removeEventListener("abort", abort); }
    } else {
      // The client presented a cursor, so it holds a baseline: it is live before the replay, which may carry publications.
      const handoff: OutboxEntry[] = [this.#health("live")];
      for (const entry of resume.replay) {
        if (entry.kind === "change" && entry.day === day) handoff.push({ kind: "change", change: entry.change, rows: [], sync: [], reads: [] });
        if (entry.kind === "publication") handoff.push({ kind: "ready", envelope: publicationFor(entry.publication, day) });
      }
      handoff.push({ kind: "change", change: this.#unstamped({ cursor: this.#projection.takeCursor(), position: this.#projection.position() }),
        ...this.#syncRows.readFor([subscriber]), reads: this.#runPanels.readOne(subscriber) });
      subscriber.replay(resume.presentedCursor, handoff);
    }
    // What is ready now goes out at once; the rest waits in the outbox for its rows.
    const initial: DashboardStreamEnvelope[] = [hello];
    subscriber.drainInitial(initial);

    // A hub closed while the snapshot was read has already closed this connection.
    if (!subscriber.isClosed) this.#subscribers.add(subscriber);
    const read = (): Promise<DashboardStreamEnvelope | undefined> => subscriber.read();
    return Object.freeze({
      initial: Object.freeze(initial),
      next: read,
      get pending(): number {
        return subscriber.pending;
      },
      close: (): void => { this.#closeSubscriber(subscriber); },
    });
  }
}

export function createDashboardStreamHub(deps: DashboardStreamHubDeps): DashboardStreamHub {
  return new DashboardStreamHub(deps);
}
