import type { z } from "zod";
import { DashboardStreamEnvelopeSchema, StreamRowSchema, type DashboardStreamEnvelope, type RunPanel } from "../../../../models/dashboard/subscription.js";
import { WireErrorSchema } from "../../../../models/dashboard/primitives.js";
import type { NoteWireSchema } from "../../../../models/dashboard/run-detail.js";
import type { TimelineEventRecord } from "../../../../models/events/timeline.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import type { RunId } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { TargetNotFoundError } from "../../../runs/commands/refusals.js";
import { errorText } from "../../../runs/lifecycle/support.js";
import type { failureStatus } from "../routes/failure-status.js";
import type { RowRead, RunPanelRow, StreamOutbox as Subscriber, UnstampedChange } from "./stream-outbox.js";

export const ROW_READ_DEADLINE_MS = 5_000;
export const ROW_RETRY_MS = 5_000;

export interface StreamRowContext {
  readonly subscribers: ReadonlySet<Subscriber>;
  readonly change: (position?: number) => UnstampedChange;
  readonly schedule: ((delayMs: number, task: () => void) => () => void) | undefined;
  readonly clock: Pick<Clock, "monotonicMs">;
}

interface RunPanelProjection {
  health(): { readonly state: "live" | "degraded" };
  generation(): number;
  position(): number;
}

export interface DashboardStreamRunPanels {
  read(runId: RunId, signal: AbortSignal): Promise<Extract<RunPanel, { state: "available" }>>;
  describeRefusal: typeof failureStatus;
  committedNotes?: {
    subscribe(listener: (records: readonly TimelineEventRecord[]) => void): () => void;
    project(runId: RunId, records: readonly TimelineEventRecord[]): readonly z.output<typeof NoteWireSchema>[];
  };
}

function defaultSchedule(delayMs: number, task: () => void): () => void {
  const timer = setTimeout(task, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

function refusedRow(key: RunId, error: unknown, describe: typeof failureStatus): { row: RunPanelRow; retry: boolean } {
  try {
    if (errorText(error) === "") return { row: failedRow(key), retry: true };
    const { status, body } = describe(error);
    const wire = WireErrorSchema.parse({ state: "error", code: body.code, message: body.message, retryable: body.retryable });
    return { row: { model: "run-panel", key, value: { state: "refused", error: wire } }, retry: status >= 500 };
  } catch {
    return { row: failedRow(key), retry: true };
  }
}

export const readFailed = (): z.infer<typeof WireErrorSchema> => WireErrorSchema.parse({
  state: "error", code: "DASHBOARD_READ_FAILED", message: ERROR_CATALOG.DASHBOARD_READ_FAILED.text, retryable: true,
});

function failedRow(key: RunId): RunPanelRow {
  return { model: "run-panel", key, value: { state: "refused", error: readFailed() } };
}

export class StreamRunPanels {
  readonly #source: DashboardStreamRunPanels | undefined;
  readonly #projection: RunPanelProjection;
  readonly #context: StreamRowContext;
  readonly #schedule: NonNullable<StreamRowContext["schedule"]>;
  readonly #keyTails = new Map<RunId, Promise<void>>();
  readonly #retries = new Map<RunId, () => void>();

  constructor(source: DashboardStreamRunPanels | undefined, projection: RunPanelProjection, context: StreamRowContext) {
    this.#source = source;
    this.#projection = projection;
    this.#context = context;
    this.#schedule = context.schedule ?? defaultSchedule;
  }

  get available(): boolean {
    return this.#source !== undefined;
  }

  subscribeNotes(): (() => void) | undefined {
    return this.#source?.committedNotes?.subscribe(notes => this.#publishNotes(notes));
  }

  clearRetries(): void {
    for (const cancel of this.#retries.values()) cancel();
    this.#retries.clear();
  }

  #publishNotes(notes: readonly TimelineEventRecord[]): void {
    const source = this.#source?.committedNotes;
    if (source === undefined || this.#projection.health().state !== "live") return;
    const byRun = new Map<RunId, TimelineEventRecord[]>();
    for (const note of notes) {
      if (note.scope.kind !== "run") throw new Error("dashboard stream received a committed note without a run");
      const records = byRun.get(note.scope.runId);
      if (records === undefined) byRun.set(note.scope.runId, [note]);
      else records.push(note);
    }
    for (const [runId, records] of byRun) {
      const subscribers = [...this.#context.subscribers].filter(subscriber => subscriber.run === runId && subscriber.isOpen);
      if (subscribers.length === 0) continue;
      let envelope: DashboardStreamEnvelope;
      try {
        envelope = DashboardStreamEnvelopeSchema.parse({
          type: "run-notes", runId, projectionGeneration: this.#projection.generation(), notes: source.project(runId, records),
        });
      } catch (error) {
        if (!(error instanceof TargetNotFoundError)) throw error;
        this.publishRows([runId], this.#projection.position());
        continue;
      }
      if (envelope.type !== "run-notes") throw new Error("dashboard stream notes parsed as another envelope");
      for (const subscriber of subscribers) subscriber.push({ kind: "ready", envelope });
    }
  }

  publishRows(runIds: readonly RunId[], position: number): void {
    const owed = [...this.#context.subscribers].filter(subscriber => subscriber.isOpen
      && subscriber.run !== undefined && runIds.includes(subscriber.run));
    if (owed.length === 0) return;
    const change = this.#context.change(position);
    const readsFor = this.readsFor(owed);
    for (const subscriber of owed) subscriber.push({ kind: "change", change, rows: [], sync: [], reads: readsFor(subscriber) });
  }

  readsFor(subscribers: readonly Subscriber[]): (subscriber: Subscriber) => readonly RowRead[] {
    const owners = new Map<RunId, Subscriber[]>();
    for (const subscriber of subscribers) {
      if (subscriber.run === undefined || !subscriber.isOpen) continue;
      const list = owners.get(subscriber.run);
      if (list === undefined) owners.set(subscriber.run, [subscriber]);
      else list.push(subscriber);
    }
    const reads = new Map([...owners].map(([key, list]) => [key, this.#startRead(key, list)]));
    return subscriber => {
      const read = subscriber.run === undefined ? undefined : reads.get(subscriber.run);
      return read === undefined ? [] : [read];
    };
  }

  readOne(subscriber: Subscriber): readonly RowRead[] {
    return subscriber.run === undefined ? [] : [this.#startRead(subscriber.run, [subscriber])];
  }

  #startRead(key: RunId, owners: readonly Subscriber[]): RowRead {
    const runPanels = this.#source;
    if (runPanels === undefined) throw new Error("dashboard stream has no run panel reader for a run topic");
    const read: RowRead = { key, owners: new Set(owners), controller: new AbortController(), settled: false, retry: false };
    let settleOwn: () => void = () => undefined;
    const own = new Promise<void>(resolve => { settleOwn = resolve; });
    const previous = this.#keyTails.get(key);
    const tail = previous === undefined ? own : Promise.all([previous, own]).then(() => undefined);
    this.#keyTails.set(key, tail);
    void tail.then(() => { if (this.#keyTails.get(key) === tail) this.#keyTails.delete(key); });
    let cancelDeadline: () => void = () => undefined;
    const finish = (row: RunPanelRow | undefined, retry: boolean): void => {
      if (read.settled) return;
      read.settled = true;
      cancelDeadline();
      settleOwn();
      if (row === undefined) return;
      const parsed = StreamRowSchema.safeParse(row);
      if (parsed.success) {
        if (parsed.data.model !== "run-panel") throw new Error(`run panel ${key} parsed as another row`);
        read.row = parsed.data;
        read.retry = retry;
      } else {
        const refused = refusedRow(key, new Error(`run panel ${key} failed validation: ${parsed.error.message}`), runPanels.describeRefusal);
        read.row = refused.row;
        read.retry = refused.retry;
      }
      this.#afterRead(read);
    };
    read.controller.signal.addEventListener("abort", () => finish(undefined, false), { once: true });
    const timedOut = (): void => {
      finish(failedRow(key), true);
      read.controller.abort();
    };
    const begin = (): void => {
      if (read.settled) return;
      const startedAt = this.#context.clock.monotonicMs();
      cancelDeadline = this.#schedule(ROW_READ_DEADLINE_MS, timedOut);
      const late = (): boolean => this.#context.clock.monotonicMs() - startedAt >= ROW_READ_DEADLINE_MS;
      new Promise<Extract<RunPanel, { state: "available" }>>(resolve => resolve(runPanels.read(key, read.controller.signal))).then(
        value => {
          if (late()) timedOut();
          else finish({ model: "run-panel", key, value }, false);
        },
        (error: unknown) => {
          if (read.settled) return;
          if (late()) {
            timedOut();
            return;
          }
          const refused = refusedRow(key, error, runPanels.describeRefusal);
          finish(refused.row, refused.retry);
        },
      );
    };
    if (previous === undefined) begin();
    else void previous.then(begin);
    return read;
  }

  #afterRead(read: RowRead): void {
    const owedElsewhere = [...this.#context.subscribers].some(subscriber => subscriber.run === read.key
      && subscriber.isOpen && !read.owners.has(subscriber));
    if (read.retry) this.#scheduleRetry(read.key);
    else if (!owedElsewhere) this.#cancelRetry(read.key);
    for (const owner of read.owners) owner.deliver();
  }

  #cancelRetry(key: RunId): void {
    this.#retries.get(key)?.();
    this.#retries.delete(key);
  }

  #scheduleRetry(key: RunId): void {
    this.#cancelRetry(key);
    let live = true;
    const fire = (): void => {
      if (!live) return;
      live = false;
      this.#retries.delete(key);
      this.publishRows([key], this.#projection.position());
    };
    const cancelTimer = this.#schedule(ROW_RETRY_MS, fire);
    this.#retries.set(key, () => { live = false; cancelTimer(); });
  }
}
