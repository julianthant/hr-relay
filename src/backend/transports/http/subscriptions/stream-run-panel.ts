import { modelDeadlineError } from "../../../runs/queries/run-detail/model-bodies.js";
import type { z } from "zod";
import { DashboardStreamEnvelopeSchema, StreamRowSchema, type DashboardStreamEnvelope, type RunPanel } from "../../../../models/dashboard/subscription.js";
import { WireErrorSchema } from "../../../../models/dashboard/primitives.js";
import type { NoteWireSchema } from "../../../../models/dashboard/run-detail.js";
import { catalogedError } from "../../../../models/failures/cataloged-error.js";
import type { TimelineEventRecord } from "../../../../models/events/timeline.js";
import type { RunId } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { TargetNotFoundError } from "../../../runs/commands/refusals.js";
import { errorText } from "../../../runs/lifecycle/support.js";
import { traceRunReadPhases } from "../../../runs/queries/run-detail/read-lane.js";
import type { failureStatus } from "../routes/failure-status.js";
import type { RowRead, RunPanelRow, StreamOutbox as Subscriber, UnstampedChange } from "./stream-outbox.js";
import { readFailed, recordReadFailure, type ReadFailureCause, type StreamReadDiagnostics } from "./stream-read-diagnostics.js";

export const ROW_READ_DEADLINE_MS = 5_000;
export const ROW_RETRY_MS = 5_000;
export interface StreamRowContext {
  readonly subscribers: ReadonlySet<Subscriber>;
  readonly change: (position?: number) => UnstampedChange;
  readonly schedule: ((delayMs: number, task: () => void) => () => void) | undefined;
  readonly clock: Pick<Clock, "monotonicMs">;
  readonly readDiagnostics?: StreamReadDiagnostics | undefined;
}
interface RunPanelProjection {
  health(): { readonly state: "live" | "degraded" };
  generation(): number;
  position(): number;
}
export interface DashboardStreamRunPanels {
  read(runId: RunId, signal: AbortSignal): Promise<Extract<RunPanel, { state: "available" }>>;
  describeRefusal: typeof failureStatus;
  coverageKey?(): string | undefined;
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

function describeRow(error: unknown, describe: typeof failureStatus): { wire: z.infer<typeof WireErrorSchema>; retry: boolean } {
  try {
    if (catalogedError(error) === undefined && errorText(error) === "") return { wire: readFailed(), retry: true };
    const { status, body } = describe(error);
    const wire = WireErrorSchema.parse({ state: "error", code: body.code, message: body.message, retryable: body.retryable });
    return { wire, retry: status >= 500 || wire.code === "READ_LANE_RESTARTED" };
  } catch {
    return { wire: readFailed(), retry: true };
  }
}

function refusedRow(key: RunId, error: z.infer<typeof WireErrorSchema>): RunPanelRow {
  return { model: "run-panel", key, value: { state: "refused", error } };
}
export class StreamRunPanels {
  readonly available: boolean;
  readonly #source: DashboardStreamRunPanels | undefined;
  readonly #projection: RunPanelProjection;
  readonly #context: StreamRowContext;
  readonly #schedule: NonNullable<StreamRowContext["schedule"]>;
  readonly #keyTails = new Map<RunId, Promise<void>>();
  readonly #retries = new Map<RunId, () => void>();

  constructor(source: DashboardStreamRunPanels | undefined, projection: RunPanelProjection, context: StreamRowContext) {
    this.#source = source;
    this.available = source !== undefined;
    this.#projection = projection;
    this.#context = context;
    this.#schedule = context.schedule ?? defaultSchedule;
  }
  coverageKey(): string | undefined {
    try { return this.#source?.coverageKey?.(); }
    catch (error) {
      recordReadFailure(this.#context.readDiagnostics, { area: "run-panel", fallback: "ROW_REFUSAL_UNDESCRIBED", error });
      return;
    }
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
  #queueRead(key: RunId) {
    const { promise: own, resolve: settleOwn } = Promise.withResolvers<void>();
    const previous = this.#keyTails.get(key);
    const tail = previous === undefined ? own : Promise.all([previous, own]).then(() => undefined);
    this.#keyTails.set(key, tail);
    void tail.then(() => { if (this.#keyTails.get(key) === tail) this.#keyTails.delete(key); });
    return { previous, settleOwn };
  }

  #readFailure(key: RunId, runPanels: DashboardStreamRunPanels) {
    return (error: unknown, fallback: ReadFailureCause): { row: RunPanelRow; retry: boolean } => {
      const { wire, retry } = describeRow(error, runPanels.describeRefusal);
      const outcome = wire.code;
      if (outcome === "DASHBOARD_READ_FAILED" || outcome === "INTERNAL_FAILURE") {
        recordReadFailure(this.#context.readDiagnostics, { area: "run-panel", fallback, error, outcome: outcome === "INTERNAL_FAILURE" ? "INTERNAL_FAILURE" : "DASHBOARD_READ_FAILED" });
      }
      return { row: refusedRow(key, wire), retry };
    };
  }

  #startRead(key: RunId, owners: readonly Subscriber[]): RowRead {
    const runPanels = this.#source;
    if (runPanels === undefined) throw new Error("dashboard stream has no run panel reader for a run topic");
    const read: RowRead = { key, owners: new Set(owners), controller: new AbortController(), settled: false, retry: false };
    if (owners.some(owner => owner.coveredLogs)) read.coverageKey = this.coverageKey();
    const { previous, settleOwn } = this.#queueRead(key);
    let cancelDeadline: () => void = () => undefined;
    let phases: (() => string) | undefined;
    const failure = this.#readFailure(key, runPanels);
    const finish = (row: RunPanelRow | undefined, retry: boolean): void => {
      if (read.settled) return;
      read.settled = true;
      cancelDeadline();
      settleOwn();
      if (row === undefined) return;
      this.#validateRow(read, row, retry, failure);
      this.#afterRead(read);
    };
    read.controller.signal.addEventListener("abort", () => finish(undefined, false), { once: true });
    const timedOut = (error?: unknown): void => {
      if (read.settled) return;
      recordReadFailure(this.#context.readDiagnostics, { area: "run-panel", fallback: "ROW_READ_DEADLINE_EXCEEDED", phases: phases?.() });
      const unavailable = modelDeadlineError(read.controller.signal, error);
      finish(refusedRow(key, unavailable === undefined ? readFailed() : describeRow(unavailable, runPanels.describeRefusal).wire), true);
      read.controller.abort();
    };
    const begin = (): void => {
      if (read.settled) return;
      const startedAt = this.#context.clock.monotonicMs();
      phases = traceRunReadPhases(read.controller.signal, this.#context.clock);
      cancelDeadline = this.#schedule(ROW_READ_DEADLINE_MS, timedOut);
      const late = (): boolean => this.#context.clock.monotonicMs() - startedAt >= ROW_READ_DEADLINE_MS;
      new Promise<Extract<RunPanel, { state: "available" }>>(resolve => resolve(runPanels.read(key, read.controller.signal))).then(
        value => {
          if (late()) timedOut();
          else finish({ model: "run-panel", key, value }, false);
        },
        (error: unknown) => {
          if (read.settled) return;
          if (late()) return timedOut(error);
          const refused = failure(error, "ROW_REFUSAL_UNDESCRIBED");
          finish(refused.row, refused.retry);
        },
      );
    };
    if (previous === undefined) begin();
    else void previous.then(begin);
    return read;
  }
  #validateRow(read: RowRead, row: RunPanelRow, retry: boolean,
    failure: (error: unknown, fallback: ReadFailureCause) => { row: RunPanelRow; retry: boolean }): void {
    const parsed = StreamRowSchema.safeParse(row);
    if (parsed.success) {
      if (parsed.data.model !== "run-panel") throw new Error(`run panel ${read.key} parsed as another row`);
      read.row = parsed.data;
      read.retry = retry;
    } else {
      const refused = failure(new Error(`run panel ${read.key} failed validation: ${parsed.error.message}`), "SCHEMA_INVALID");
      read.row = refused.row;
      read.retry = refused.retry;
    }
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
