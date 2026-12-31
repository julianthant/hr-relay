import type { RunRecord } from "../../../../models/run/record.js";
import { ProjectionCursorSchema } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type {
  FoldCursor,
  ProjectionCursor,
  QueueProjectionReadDeps,
  RunQueueProjectionChange,
  RunQueueProjectionHealth,
} from "./projection-types.js";
import { listCanonicalRunsInTurns, type YieldTurn } from "../../queries/canonical-runs.js";

interface PreloadedRuns { readonly start: number; readonly runs: readonly RunRecord[] }
interface FoldMark { readonly position: number; readonly before: number; after: number }
const FOLD_MARK_LIMIT = 1024;
const TURN_REBUILD_ATTEMPTS = 3;

interface QueueAuthorityFoldDeps {
  readonly reader: Pick<QueueProjectionReadDeps["reader"], "withRunTreeSnapshot" | "list">;
  readonly authority: Pick<QueueProjectionReadDeps["authority"], "runStateFacts">;
  readonly clock: Clock;
  readonly scheduleRebuild?: (rebuild: () => void) => void;
  readonly replica?: true;
}

interface QueueAuthorityFoldPorts {
  changed(runIds: readonly string[], evidenceRunIds: readonly string[]): void;
  rebaseline(runs?: readonly RunRecord[]): void;
  clearDays(): void;
  reset(): void;
  clearForeground(): void;
  restamp(previous: ProjectionCursor, next: ProjectionCursor): void;
  emit(change: RunQueueProjectionChange): void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class QueueAuthorityFold {
  readonly #deps: QueueAuthorityFoldDeps;
  readonly #ports: QueueAuthorityFoldPorts;
  #position = 0;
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

  baseline(): { generation: number; cursor: number; position: number } {
    return { generation: this.#generation, cursor: this.#cursor, position: this.#position };
  }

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
        if (change.failedStart) this.#ports.clearDays();
        if (this.#deps.replica === true) return;
        if (change.runIds.length > 0) this.#ports.changed(change.runIds, change.evidenceRunIds);
        if (change.failedStart) this.#ports.emit({ kind: "snapshot", cursor: this.takeCursor(), position: this.#position });
      });
      this.#markFold(before);
    } catch (error) {
      this.degrade(`authority ingest failed: ${message(error)}`);
    }
  }

  rebuild(preloaded?: PreloadedRuns): "rebuilt" | "stale" | "degraded" {
    try {
      const rebased = this.#deps.reader.withRunTreeSnapshot([], () => {
        const change = this.#deps.authority.runStateFacts.changes(preloaded?.start);
        if (preloaded !== undefined && (change.runIds === null || change.runIds.length > 0)) return false;
        this.#position = change.position;
        this.#ports.rebaseline(preloaded?.runs);
        return true;
      });
      if (!rebased) return "stale";
    } catch (error) {
      this.#health = { state: "degraded", lastError: `authority rebuild failed: ${message(error)}` };
      return "degraded";
    }
    this.#ports.reset();
    this.#generation = Math.max(this.#generation + 1, Math.trunc(this.#deps.clock.nowMs()));
    this.#cursor = 1;
    this.#marks = [{ position: this.#position, before: 1, after: 1 }];
    this.#marksEvicted = false;
    this.#health = { state: "live" };
    this.#ports.clearForeground();
    this.#ports.emit({ kind: "generation", cursor: this.cursor() });
    for (const waiter of this.#waiters) waiter.resolve();
    this.#waiters.clear();
    return "rebuilt";
  }

  async rebuildInTurns(turn: YieldTurn): Promise<void> {
    try {
      for (let attempt = 0; attempt < TURN_REBUILD_ATTEMPTS; attempt += 1) {
        const start = this.#deps.authority.runStateFacts.changes().position;
        const runs = await listCanonicalRunsInTurns(this.#deps.reader, turn);
        if (runs !== undefined && this.rebuild({ start, runs }) !== "stale") return;
        await turn();
      }
    } catch (error) {
      this.#health = { state: "degraded", lastError: `authority rebuild failed: ${message(error)}` };
      return;
    }
    this.rebuild();
  }

  degrade(lastError: string): void {
    this.#health = { state: "degraded", lastError };
    this.#scheduleRebuild();
  }

  foldCursor(position: number): FoldCursor {
    const index = this.#marks.findIndex(mark => mark.position >= position);
    const mark = this.#marks[index];
    if (mark === undefined) return { state: "ahead" };
    if (mark.position === position) return { state: "at", cursor: mark.after };
    if (index === 0 && this.#marksEvicted) return { state: "evicted" };
    return { state: "at", cursor: mark.before };
  }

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

  #markFold(before: number): void {
    const last = this.#marks.at(-1);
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
