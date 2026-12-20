import { subscribeModelStream, type ModelStream } from "./stream-model.js";
import { onProjectionChange, publicationFor, subscribePublications, unstampedChange } from "./stream-changes.js";
import { z } from "zod";
import { DashboardStreamEnvelopeSchema, type DashboardStreamEnvelope, type NotificationArrival, type NotificationPublicationWire } from "../../../../models/dashboard/subscription.js";
import type { RunQueueProjectionChange } from "../../../runs/projections/run-queue-projection.js";
import { ProjectionCursorSchema, type RunId } from "../../../../rules/identity/ids.js";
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
  type RetainedEntry,
} from "./stream-outbox.js";
import { StreamSnapshots, type SnapshotProjection } from "./stream-snapshot.js";
import { StreamRunPanels, type DashboardStreamRunPanels, type StreamRowContext } from "./stream-run-panel.js";
import { StreamSyncRows, type InboxPosition, type StreamSyncRowSources } from "./stream-sync-rows.js";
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
  readonly modelStream?: ModelStream;
  readonly notificationPublications?: {
    readonly subscribe: NotificationInbox["onPublication"];
    readonly resolve: (publication: NotificationPublication, signal: AbortSignal) => Promise<NotificationArrival & { position?: InboxPosition }>;
  } | {
    readonly subscribe: NotificationInbox["onPublication"];
    readonly project: (publication: NotificationPublication) => { readonly publication: NotificationPublicationWire; readonly listed: NotificationWire; readonly position?: InboxPosition };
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
  readonly #model?: ReturnType<typeof subscribeModelStream>;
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
      change: position => unstampedChange({ cursor: this.#projection.takeCursor(), position: position ?? this.#projection.position() }),
    };
    this.#runPanels = new StreamRunPanels(deps.runPanels, this.#projection, rows);
    this.#syncRows = new StreamSyncRows(rows);
    this.#snapshots = new StreamSnapshots(this.#projection, {
      readRows: (owners, inboxOwners) => ({ panelReads: this.#runPanels.readsFor(owners), ...this.#syncRows.readFor(owners, inboxOwners) }),
      handoffInbox: signal => this.#syncRows.handoffInbox(signal),
      unstamped: unstampedChange,
      change: () => rows.change(),
    });
    const sources = { projection: this.#projection, subscribers: this.#subscribers, replay: this.#replay,
      snapshots: this.#snapshots, runPanels: this.#runPanels };
    if (deps.modelStream !== undefined) this.#model = subscribeModelStream(deps.modelStream, sources, owner => this.#closeSubscriber(owner));
    this.#disposeProjection = deps.projection.onChange(change => {
      if (this.#model === undefined || change.kind === "generation") onProjectionChange(sources, change);
      else if (change.kind === "snapshot") this.#model.refreshWorkers?.();
    });
    this.#disposeNotes = this.#runPanels.subscribeNotes();
    this.#disposePublications = subscribePublications(deps, sources);
    this.#syncRows.subscribe(deps);
  }

  close(): void {
    this.#model?.unsubscribe();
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
      const change = () => unstampedChange({ cursor: this.#projection.takeCursor(), position: this.#projection.position() });
      const { rows, sync } = this.#syncRows.readFor([subscriber]);
      handoff.push({ kind: "change", change: change(), rows, sync: [], reads: this.#runPanels.readOne(subscriber) });
      if (sync.length > 0) handoff.push({ kind: "change", change: change(), rows: [], sync, reads: [] });
      subscriber.replay(resume.presentedCursor, handoff);
    }
    const initial: DashboardStreamEnvelope[] = [hello];
    const position = subscriber.entries?.find(entry => entry.kind === "snapshot")?.frame.position ?? this.#projection.position();
    const check = this.#model?.connect(subscriber, position);
    subscriber.drainInitial(initial);
    if (!subscriber.isClosed) this.#subscribers.add(subscriber);
    const read = dayStreamReader(subscriber, { initial, resumed: resume !== undefined, deferMonthCounts },
      { projection: this.#projection, change: unstampedChange, diagnostics: this.#diagnostics });
    return Object.freeze({
      initial: Object.freeze(initial),
      next: async () => {
        const value = await read();
        check?.();
        return value;
      },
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
