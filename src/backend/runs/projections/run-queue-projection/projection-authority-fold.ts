import { ProjectionCursorSchema } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type {
  FoldCursor,
  ProjectionCursor,
  QueueProjectionReadDeps,
  RunQueueProjectionChange,
  RunQueueProjectionHealth,
} from "./projection-types.js";

/** One ingest of main's fold: the timeline position it reached and the cursor before and after its envelopes. */
interface FoldMark { readonly position: number; readonly before: number; after: number }
const FOLD_MARK_LIMIT = 1024;

interface QueueAuthorityFoldDeps {
  readonly reader: Pick<QueueProjectionReadDeps["reader"], "withRunTreeSnapshot">;
  readonly authority: Pick<QueueProjectionReadDeps["authority"], "runStateFacts">;
  readonly clock: Clock;
  readonly scheduleRebuild?: (rebuild: () => void) => void;
  readonly replica?: true;
}

interface QueueAuthorityFoldPorts {
  /** Publishes the runs one ingest changed. */
  changed(runIds: readonly string[], evidenceRunIds: readonly string[]): void;
  /** Rebaselines worker authority inside the rebuild's snapshot. */
  rebaseline(): void;
  /** Drops the previous generation's cached days and published rows. */
  reset(): void;
  clearForeground(): void;
  /** A minted cursor changes no row; cached days at the previous cursor move to the next. */
  restamp(previous: ProjectionCursor, next: ProjectionCursor): void;
  emit(change: RunQueueProjectionChange): void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The Queue authority journal: its position, cursor, generation, health, rebuilds and the fold marks reads wait on. */
export class QueueAuthorityFold {
  readonly #deps: QueueAuthorityFoldDeps;
  readonly #ports: QueueAuthorityFoldPorts;
  #position = 0;
  /** One step per emitted envelope; the projection is the only owner of the sequence. */
  #cursor = 1;
  #generation: number;
  #health: RunQueueProjectionHealth = { state: "live" };
  #rebuildScheduled = false;
  #marks: FoldMark[] = [{ position: 0, before: 1, after: 1 }];
  #marksEvicted = false;
  readonly #waiters = new Set<{ readonly position: number; readonly resolve: () => void }>();

  constructor(deps: QueueAuthorityFoldDeps, ports: QueueAuthorityFoldPorts) {
    this.#deps = deps;
    this.#ports = ports;
    this.#generation = Math.max(1, Math.trunc(deps.clock.nowMs()));
  }

  health(): RunQueueProjectionHealth {
    return this.#health;
  }

  generation(): number {
    return this.#generation;
  }

  position(): number {
    return this.#position;
  }

  cursor(): ProjectionCursor {
    return ProjectionCursorSchema.parse(`pc:${String(this.#cursor)}`);
  }

  /** The generation, cursor and position a day read is framed against. */
  baseline(): { generation: number; cursor: number; position: number } {
    return { generation: this.#generation, cursor: this.#cursor, position: this.#position };
  }

  /** Advance the sequence for one envelope and name its cursor. */
  takeCursor(): ProjectionCursor {
    const previous = this.cursor();
    this.#cursor += 1;
    const next = this.cursor();
    this.#ports.restamp(previous, next);
    return next;
  }

  ingest(): void {
    if (this.#health.state === "degraded") {
      this.#scheduleRebuild();
      return;
    }
    const before = this.#cursor;
    try {
      this.#deps.reader.withRunTreeSnapshot([], () => {
        const change = this.#deps.authority.runStateFacts.changes(this.#position);
        if (change.position === this.#position) return;
        if (change.runIds === null) {
          this.rebuild();
          return;
        }
        this.#position = change.position;
        if (change.runIds.length > 0 && this.#deps.replica !== true) this.#ports.changed(change.runIds, change.evidenceRunIds);
      });
      this.#markFold(before);
    } catch (error) {
      this.degrade(`authority ingest failed: ${message(error)}`);
    }
  }

  rebuild(): void {
    try {
      this.#deps.reader.withRunTreeSnapshot([], () => {
        this.#position = this.#deps.authority.runStateFacts.changes().position;
        this.#ports.rebaseline();
      });
    } catch (error) {
      this.#health = { state: "degraded", lastError: `authority rebuild failed: ${message(error)}` };
      return;
    }
    this.#ports.reset();
    this.#generation = Math.max(this.#generation + 1, Math.trunc(this.#deps.clock.nowMs()));
    this.#cursor = 1;
    this.#marks = [{ position: this.#position, before: 1, after: 1 }];
    this.#marksEvicted = false;
    this.#health = { state: "live" };
    this.#ports.clearForeground();
    this.#ports.emit({ kind: "generation", cursor: this.cursor() });
    // Every read waiting on the old generation's fold settles; its reader sees the generation moved.
    for (const waiter of this.#waiters) waiter.resolve();
    this.#waiters.clear();
  }

  degrade(lastError: string): void {
    this.#health = { state: "degraded", lastError };
    this.#scheduleRebuild();
  }

  /**
   * The cursor that names main's fold at the lane's position `T`. A batched fold that passed `T` names the cursor before
   * that batch, so its envelopes replay above the baseline. `ahead` until main folds `T`; `evicted` once its marks are gone.
   */
  foldCursor(position: number): FoldCursor {
    const index = this.#marks.findIndex(mark => mark.position >= position);
    const mark = this.#marks[index];
    if (mark === undefined) return { state: "ahead" };
    if (mark.position === position) return { state: "at", cursor: mark.after };
    if (index === 0 && this.#marksEvicted) return { state: "evicted" };
    return { state: "at", cursor: mark.before };
  }

  /** Settles once main's fold has reached `position`; a rebuild that moves past it also settles it. */
  whenFolded(position: number, signal?: AbortSignal): Promise<void> {
    if (this.#position >= position) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const onAbort = () => { this.#waiters.delete(waiter); reject(signal?.reason instanceof Error ? signal.reason : new Error("read-aborted")); };
    const waiter = { position, resolve: () => { signal?.removeEventListener("abort", onAbort); resolve(); } };
    if (signal?.aborted === true) { onAbort(); return promise; }
    signal?.addEventListener("abort", onAbort, { once: true });
    this.#waiters.add(waiter);
    return promise;
  }

  /** Records where this ingest left the fold, and wakes the reads waiting for it. */
  #markFold(before: number): void {
    const last = this.#marks.at(-1);
    // A later ingest at the same position mints above the mark: those envelopes are not part of reaching it.
    if (last === undefined || last.position < this.#position) {
      this.#marks.push({ position: this.#position, before, after: this.#cursor });
      if (this.#marks.length > FOLD_MARK_LIMIT) { this.#marks.shift(); this.#marksEvicted = true; }
    }
    for (const waiter of [...this.#waiters]) {
      if (waiter.position > this.#position) continue;
      this.#waiters.delete(waiter);
      waiter.resolve();
    }
  }

  #scheduleRebuild(): void {
    if (this.#rebuildScheduled) return;
    this.#rebuildScheduled = true;
    const schedule = this.#deps.scheduleRebuild ?? ((rebuild: () => void): void => rebuild());
    schedule(() => {
      try {
        if (this.#health.state === "degraded") this.rebuild();
      } finally {
        this.#rebuildScheduled = false;
      }
    });
  }
}
