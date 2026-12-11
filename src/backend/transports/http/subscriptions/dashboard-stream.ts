import { z } from "zod";
import { DashboardStreamEnvelopeSchema, type DashboardStreamEnvelope, type NotificationPublicationWire } from "../../../../models/dashboard/subscription.js";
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
import { dayStreamReader } from "./stream-month-counts.js";
export { framedEnvelopeText } from "./stream-snapshot-envelope.js";
export type { DashboardStreamRunPanels } from "./stream-run-panel.js";

export interface DashboardStreamConnection {
  readonly initial: readonly DashboardStreamEnvelope[];
  next(): Promise<DashboardStreamEnvelope | undefined>;
  readonly pending: number;
  close(): void;
}

interface DashboardStreamProjection extends SnapshotProjection {
  onChange(listener: (change: RunQueueProjectionChange) => void): () => void;
  health(): { readonly state: "live" | "degraded" };
  cursor(): ChangeEnvelope["cursor"];
  descriptorSetHash(): string;
}

export interface DashboardStreamHubDeps extends StreamSyncRowSources {
  readonly projection: DashboardStreamProjection;
  readonly notificationPublications?: {
    readonly subscribe: NotificationInbox["onPublication"];
    readonly project: (publication: NotificationPublication) => { readonly publication: NotificationPublicationWire; readonly listed: NotificationWire };
    readonly target: (publication: NotificationPublication) => NotificationTarget;
  };
  readonly backfillGaps: Pick<BackfillGapNotifier, "detected">;
  readonly runPanels?: DashboardStreamRunPanels;
  readonly retention?: number;
  readonly maxPending?: number;
  readonly readDiagnostics?: StreamRowContext["readDiagnostics"];
  readonly schedule?: NonNullable<StreamRowContext["schedule"]>;
  readonly clock?: Pick<Clock, "monotonicMs">;
}

type ResumeDecision =
  | { readonly state: "resumable"; readonly presentedCursor: ProjectionCursor; readonly replay: readonly RetainedEntry[] }
  | { readonly state: "gap"; readonly reason: "cursor-expired" | "snapshot-boundary" }
  | { readonly state: "fresh" };

type DaySubscription = Readonly<{ day: string; run?: RunId; lastEventId?: string; lastProjectionGeneration?: number; deferMonthCounts?: true }>;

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
  readonly #diagnostics: DashboardStreamHubDeps["readDiagnostics"];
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
    this.#diagnostics = deps.readDiagnostics;
    const rows: StreamRowContext = {
      subscribers: this.#subscribers,
      schedule: deps.schedule,
      readDiagnostics: deps.readDiagnostics,
      clock: deps.clock ?? systemClock,
      change: position => this.#unstamped({ cursor: this.#projection.takeCursor(), position: position ?? this.#projection.position() }),
    };
    this.#runPanels = new StreamRunPanels(deps.runPanels, this.#projection, rows);
    this.#syncRows = new StreamSyncRows(rows);
    this.#snapshots = new StreamSnapshots(this.#projection, {
      readRows: (owners, inboxOwners) => ({ panelReads: this.#runPanels.readsFor(owners), ...this.#syncRows.readFor(owners, inboxOwners) }),
      unstamped: input => this.#unstamped(input),
      change: () => rows.change(),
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
    return { kind: "ready", envelope: { type: "health", state } };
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
      this.#replay.retain({ cursorNumber: cursor, kind: "snapshot" });
      this.#snapshots.publish(change, cursor, this.#subscribers);
      return;
    }
    const unstamped = this.#unstamped({ cursor: change.cursor, position: change.position, day: change.patch });
    this.#replay.retain({ cursorNumber: cursor, kind: "change", day: change.day, change: unstamped });
    const target = change.patch.target.runId;
    const everyDay = change.patch.operation === "advance-queue-revision";
    const servesDay = (day: string): boolean => everyDay || day === change.day;
    const owed = [...this.#subscribers].filter(subscriber => servesDay(subscriber.day) || subscriber.run === target);
    const readsFor = this.#runPanels.readsFor(owed.filter(subscriber => subscriber.run === target));
    const rowsOnly = owed.some(subscriber => !servesDay(subscriber.day))
      ? this.#unstamped({ cursor: change.cursor, position: change.position }) : undefined;
    for (const subscriber of owed) {
      const shared = servesDay(subscriber.day) ? unstamped : rowsOnly;
      if (shared === undefined) throw new Error("dashboard stream rows-only change was not built for another day's subscriber");
      subscriber.push({ kind: "change", change: shared, rows: [], sync: [], reads: readsFor(subscriber) });
    }
  }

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

  async connect(input: DaySubscription, signal?: AbortSignal): Promise<DashboardStreamConnection> {
    signal?.throwIfAborted();
    if (this.#sourcesDisposed) throw new Error("dashboard stream hub is closed");
    const day = z.iso.date().parse(input.day);
    if (input.run !== undefined && !this.#runPanels.available) throw new Error("dashboard stream does not serve run topics");
    const decision = this.#resumeDecision(input);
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
    return this.#admit({ ...input, day }, decision.state === "resumable" ? decision : undefined, signal);
  }

  async #admit({ day, run, deferMonthCounts }: DaySubscription, resume: Extract<ResumeDecision, { state: "resumable" }> | undefined,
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
      await this.#frameInitialDay(subscriber, signal, deferMonthCounts);
    } else {
      const handoff: OutboxEntry[] = [this.#health("live")];
      for (const entry of resume.replay) {
        if (entry.kind === "change" && (entry.day === day || entry.change.day?.operation === "advance-queue-revision")) handoff.push({ kind: "change", change: entry.change, rows: [], sync: [], reads: [] });
        if (entry.kind === "publication") handoff.push({ kind: "ready", envelope: publicationFor(entry.publication, day) });
      }
      handoff.push({ kind: "change", change: this.#unstamped({ cursor: this.#projection.takeCursor(), position: this.#projection.position() }),
        ...this.#syncRows.readFor([subscriber]), reads: this.#runPanels.readOne(subscriber) });
      subscriber.replay(resume.presentedCursor, handoff);
    }
    const initial: DashboardStreamEnvelope[] = [hello];
    subscriber.drainInitial(initial);
    if (!subscriber.isClosed) this.#subscribers.add(subscriber);
    const read = dayStreamReader(subscriber, { initial, resumed: resume !== undefined, deferMonthCounts },
      { projection: this.#projection, change: input => this.#unstamped(input), diagnostics: this.#diagnostics });
    return Object.freeze({
      initial: Object.freeze(initial),
      next: read,
      get pending(): number { return subscriber.pending; },
      close: (): void => { this.#closeSubscriber(subscriber); },
    });
  }

  async #frameInitialDay(subscriber: Subscriber, signal: AbortSignal | undefined, deferMonthCounts?: true): Promise<void> {
    this.#projection.takeCursor();
    const framed = Promise.withResolvers<void>();
    subscriber.framed = framed;
    const abort = () => framed.reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      this.#snapshots.handoff(subscriber, deferMonthCounts);
      this.#subscribers.add(subscriber);
      subscriber.push(this.#health("live"));
      await framed.promise;
    } catch (error) {
      this.#closeSubscriber(subscriber);
      throw error;
    } finally { signal?.removeEventListener("abort", abort); }
  }
}

export function createDashboardStreamHub(deps: DashboardStreamHubDeps): DashboardStreamHub {
  return new DashboardStreamHub(deps);
}
