import { setImmediate as nextTurn } from "node:timers/promises";
import type { NotificationInbox } from "./inbox.js";
import { deriveNotificationDedupeFingerprint, type NotificationTriggerEvent } from "../../../rules/notifications/notification-triggers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { AuthoritySnapshotChangedError } from "../../storage/sqlite/authority-errors.js";

export type NotificationObservation = Readonly<{ event: NotificationTriggerEvent; source: { identity: string; occurredAt: string } }>;
export type NotificationSourceRead = Readonly<{ observations: readonly NotificationObservation[]; diagnostics: readonly "NOTIFICATION_RECEIPT_MISSING"[] }>;
export type NotificationObservationStatus = Readonly<{ state: "ready" | "failed" | "stopped"; code?: "NOTIFICATION_OBSERVATION_FAILED" | "NOTIFICATION_RECEIPT_MISSING"; pending: number }>;

type ObserverDependencies = {
  inbox: Pick<NotificationInbox, "publish">;
  read(): NotificationSourceRead | Promise<NotificationSourceRead>;
  health(): Promise<void>;
};

function publicationTurns() {
  let remaining = 8;
  let turn = Promise.resolve();
  return () => {
    if (remaining === 0) {
      remaining = 8;
      turn = turn.then(() => nextTurn());
    }
    remaining -= 1;
    return turn;
  };
}

class NotificationObserver {
  private readonly publicationTurn = publicationTurns();
  constructor(private readonly deps: ObserverDependencies) {}

  private stopped = false;
  private drained = false;
  private healthFailure: NotificationObservationStatus["code"];
  private running: Promise<void> | undefined;
  private sourceScan: Promise<void> | undefined;
  private rerunSources = false;
  private retrySources = false;
  private diagnostics: readonly NonNullable<NotificationObservationStatus["code"]>[] = [];
  private readonly pendingBySource = new Map<string, NotificationObservation>();
  private readonly queues = new Map<string, Set<NotificationObservation>>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly needsRetry = () => this.queues.size > this.active.size;
  private readonly statusListeners = new Set<() => void>();
  private reported = canonicalJsonStringify({ state: "ready", pending: 0 });
  readonly statusMoved = (): void => {
    const next = canonicalJsonStringify(this.status());
    if (next === this.reported) return;
    this.reported = next;
    for (const listener of [...this.statusListeners]) listener();
  };

  readonly enqueue = (item: NotificationObservation) => {
    const id = item.source.identity;
    const prior = this.pendingBySource.get(id);
    if (prior !== undefined) {
      if (canonicalJsonStringify(prior.event) !== canonicalJsonStringify(item.event)) throw new Error("NOTIFICATION_PENDING_SOURCE_CONFLICT");
      return;
    }
    const key = deriveNotificationDedupeFingerprint(item.event);
    let queue = this.queues.get(key);
    if (queue === undefined) {
      queue = new Set();
      this.queues.set(key, queue);
    }
    queue.add(item);
    this.pendingBySource.set(id, item);
  };

  readonly acceptSources = (read: NotificationSourceRead | undefined): Promise<void> | undefined => {
    this.diagnostics = read === undefined ? ["NOTIFICATION_OBSERVATION_FAILED"] : read.diagnostics;
    try {
      for (const item of read?.observations ?? []) this.enqueue(item);
    } catch { this.diagnostics = ["NOTIFICATION_OBSERVATION_FAILED"]; }
    for (const [key, queue] of this.queues) {
      if (this.active.has(key)) continue;
      this.active.set(key, Promise.resolve().then(async () => {
        for (const item of queue) {
          await this.publicationTurn();
          try { await this.deps.inbox.publish(item.event, item.source); }
          catch { break; }
          queue.delete(item);
          this.pendingBySource.delete(item.source.identity);
        }
        this.active.delete(key);
        if (queue.size === 0) this.queues.delete(key);
        this.statusMoved();
      }));
    }
    this.statusMoved();
    if (this.active.size > 0) return Promise.all(this.active.values()).then(() => {});
  };
  readonly sourceFailure = (error: unknown): Promise<void> | undefined => {
    if (error instanceof AuthoritySnapshotChangedError) {
      this.retrySources = true;
      return;
    }
    return this.acceptSources(undefined);
  };
  readonly observeSources = (changed?: () => boolean): Promise<void> | undefined => {
    if (this.stopped) return;
    let read: ReturnType<typeof this.deps.read>;
    try {
      if (changed !== undefined && !changed() && !this.retrySources && !this.needsRetry() && this.diagnostics.length === 0) return;
      if (this.sourceScan !== undefined) {
        this.rerunSources = true;
        return this.sourceScan;
      }
      read = this.deps.read();
    } catch (error) { return this.sourceFailure(error); }
    this.retrySources = false;
    if (!(read instanceof Promise)) return this.acceptSources(read);

    this.sourceScan = read.then(
      result => ({ publications: this.acceptSources(result) }),
      (error: unknown) => ({ publications: this.sourceFailure(error) }),
    ).finally(() => {
      this.sourceScan = undefined;
      if (this.rerunSources) {
        this.rerunSources = false;
        void this.observeSources();
      }
    }).then(({ publications }) => publications);
    return this.sourceScan;
  };
  readonly observe = (): Promise<void> => {
    if (this.stopped) return Promise.resolve();
    if (this.running !== undefined) return this.running;
    this.running = (async () => {
      const publications = this.observeSources();
      if (publications !== undefined) await publications;
      try {
        await this.deps.health();
        this.healthFailure = undefined;
      } catch { this.healthFailure = "NOTIFICATION_OBSERVATION_FAILED"; }
      this.statusMoved();
    })().finally(() => { this.running = undefined; });
    return this.running;
  };
  readonly status = (): NotificationObservationStatus => {
    const pending = this.pendingBySource.size + this.diagnostics.length + Number(this.healthFailure !== undefined);
    const code = this.healthFailure ?? (this.needsRetry() ? "NOTIFICATION_OBSERVATION_FAILED" : this.diagnostics[0]);
    if (code !== undefined) return { state: "failed", code, pending };
    return { state: this.drained ? "stopped" : "ready", pending };
  };
  readonly onStatusChange = (listener: () => void): (() => void) => {
    this.statusListeners.add(listener);
    return () => { this.statusListeners.delete(listener); };
  };
  readonly stop = async () => {
    this.stopped = true;
    await this.sourceScan;
    await Promise.all([this.running, ...this.active.values()]);
    this.drained = true;
    this.statusMoved();
  };
}

export function createNotificationObserver(deps: ObserverDependencies) {
  const { observe, observeSources, status, onStatusChange, stop } = new NotificationObserver(deps);
  return Object.freeze({ observe, observeSources, status, onStatusChange, stop });
}
