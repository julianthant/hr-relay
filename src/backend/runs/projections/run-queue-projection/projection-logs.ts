import { setImmediate as yieldTurn } from "node:timers/promises";
import type { SpanEventWire } from "../../../../models/events/span-wire.js";
import type { TimelineRepository } from "../../../../models/events/timeline.js";
import type { RunId } from "../../../../rules/identity/ids.js";
import { readTimelineRecords, timelineSpanLocation, type TimelineLine } from "../../../storage/events/timeline-reader.js";
import { ProjectionDegradedError } from "../../commands/refusals.js";
import { RunTimelineFold, type ProjectedRunLogSnapshot, type RunFoldRecord } from "../run-timeline-fold.js";
import type { RunQueueProjectionHealth } from "./projection-types.js";

export const PROJECTION_SPAN_TYPES = [
  "run.queued", "run.claimed", "run.requeued", "span.started", "span.ended",
  "gate.opened", "gate.resolved", "transaction.fenced", "data.observed",
] satisfies SpanEventWire["t"][];

const PROJECTION_SPAN_TYPE_SET: ReadonlySet<string> = new Set(PROJECTION_SPAN_TYPES);

type TimelineTail = ReturnType<typeof readTimelineRecords>;
type TimelineRecord = TimelineTail["records"][number];

function isProjectionSpan(record: TimelineRecord): boolean {
  return record.payload.kind === "span" && PROJECTION_SPAN_TYPE_SET.has(record.payload.event.t);
}

function projectionEvents(records: readonly TimelineRecord[]) {
  return records.map(record => {
    if (record.payload.kind !== "span" || record.payload.event.t === "transaction.previewed") {
      throw new ProjectionDegradedError("unexpected projection timeline kind");
    }
    const event = record.payload.event;
    return { event, line: timelineSpanLocation(record) };
  });
}

type ProjectionEvent = ReturnType<typeof projectionEvents>[number];
function compareEvents(left: ProjectionEvent, right: ProjectionEvent): number {
  return left.event.ts.localeCompare(right.event.ts) || left.line.lineNumber - right.line.lineNumber;
}

// Merge sorted worker pages without a single sort or copy of the entire retained history.
function mergeReplayPages(left: Iterator<ProjectionEvent>, right: Iterator<ProjectionEvent>): IterableIterator<ProjectionEvent> {
  let a = left.next(), b = right.next();
  return (function* () {
    while (!a.done || !b.done) {
      if (!a.done && (b.done || compareEvents(a.value, b.value) <= 0)) { yield a.value; a = left.next(); }
      else if (!b.done) { yield b.value; b = right.next(); }
    }
  })();
}

function failure(prefix: string, error: unknown): RunQueueProjectionHealth {
  return { state: "degraded", lastError: `${prefix}: ${error instanceof Error ? error.message : String(error)}` };
}

interface LogsPollPorts {
  current(): boolean;
  position(): number;
  ingest(tail: TimelineTail): void;
  replace(fold: RunTimelineFold, through: number): void;
}

/** One background poll's view of the Logs: it admits live tails, or replays pages into an ordered replacement fold. */
export class QueueLogsPoll {
  readonly #replay: (IterableIterator<ProjectionEvent> | undefined)[] = [];
  readonly #ports: LogsPollPorts;
  #rebuilt?: RunTimelineFold;

  constructor(readonly rebuilding: boolean, readonly after: number, ports: LogsPollPorts) {
    this.#ports = ports;
  }

  current(): boolean {
    return this.#ports.current();
  }

  take(page: TimelineTail): void {
    if (this.rebuilding && page.records.length > 0) this.#queue(page.records);
    else if (!this.rebuilding && page.cursor > this.#ports.position()) {
      // A synchronous command may already have consumed part or all of this page.
      const position = this.#ports.position();
      this.#ports.ingest({ records: page.records.filter(row => row.cursor > position), cursor: page.cursor });
    }
  }

  /** Folds a replay in order, yielding every `pageSize` events; false once the poll is overtaken. */
  async finish(pageSize: number): Promise<boolean> {
    if (!this.rebuilding) return true;
    const rebuilt = new RunTimelineFold();
    const ordered = this.#replay.reduce<IterableIterator<ProjectionEvent> | undefined>((left, right) =>
      left === undefined ? right : right === undefined ? left : mergeReplayPages(left, right), undefined);
    let count = 0;
    for (const { event, line } of ordered ?? []) {
      rebuilt.apply(event, line);
      if (++count % pageSize === 0) {
        await yieldTurn();
        if (!this.current()) return false;
      }
    }
    this.#rebuilt = rebuilt;
    return true;
  }

  adopt(through: number): void {
    if (this.#rebuilt !== undefined) this.#ports.replace(this.#rebuilt, through);
  }

  #queue(records: readonly TimelineRecord[]): void {
    let events: IterableIterator<ProjectionEvent> = projectionEvents(records).sort(compareEvents).values();
    let level = 0;
    for (const previous of this.#replay) {
      if (previous === undefined) break;
      events = mergeReplayPages(previous, events);
      this.#replay[level++] = undefined;
    }
    this.#replay[level] = events;
  }
}

interface QueueLogsDeps {
  readonly timeline: TimelineRepository;
  readonly replica?: true;
}

/** The observed Logs: their own timeline cursor, generation, health and fold, independent of Queue authority. */
export class QueueLogs {
  readonly #deps: QueueLogsDeps;
  readonly #touched: (runIds: readonly RunId[]) => void;
  #fold = new RunTimelineFold();
  #cursor = 0;
  #health: RunQueueProjectionHealth = { state: "live" };
  #generation = 1;

  constructor(deps: QueueLogsDeps, touched: (runIds: readonly RunId[]) => void) {
    this.#deps = deps;
    this.#touched = touched;
  }

  position(): number {
    return this.#cursor;
  }

  health(): RunQueueProjectionHealth {
    return this.#health;
  }

  read(runId: string): RunFoldRecord | undefined {
    return this.#fold.read(runId);
  }

  snapshot(runId: string): ProjectedRunLogSnapshot {
    if (this.#health.state === "degraded") {
      throw new ProjectionDegradedError(
        `the log projection is degraded and refuses to serve observed logs: ${this.#health.lastError ?? "unknown"}`,
      );
    }
    return this.#fold.logSnapshot(runId, this.#generation);
  }

  apply(event: SpanEventWire, line?: TimelineLine): void {
    try {
      this.#fold.apply(event, line);
    } catch (error) {
      this.#health = failure(`projection apply failed for ${event.t}`, error);
    }
  }

  ingest(): void {
    if (this.#health.state === "degraded") {
      this.rebuild();
      return;
    }
    try {
      this.#ingestTail(readTimelineRecords(this.#deps.timeline, this.#cursor, undefined,
        this.#deps.replica === true ? PROJECTION_SPAN_TYPES : undefined));
    } catch (error) {
      this.#health = failure("timeline ingest failed", error);
    }
  }

  /** Rebuild log presentation from its own retained events. */
  rebuild(): void {
    try {
      const whole = readTimelineRecords(this.#deps.timeline, 0, undefined, PROJECTION_SPAN_TYPES);
      const events = projectionEvents(whole.records).sort(compareEvents);
      this.#fold = new RunTimelineFold();
      for (const { event, line } of events) this.#fold.apply(event, line);
      this.#finishRebuild(whole.cursor);
    } catch (error) {
      this.#health = failure("timeline rebuild failed", error);
    }
  }

  fail(error: unknown): void {
    this.#health = failure("timeline background read failed", error);
  }

  openPoll(): QueueLogsPoll {
    const generation = this.#generation, rebuilding = this.#health.state === "degraded";
    return new QueueLogsPoll(rebuilding, rebuilding ? 0 : this.#cursor, {
      current: () => generation === this.#generation && rebuilding === (this.#health.state === "degraded"),
      position: () => this.#cursor,
      ingest: tail => this.#ingestTail(tail),
      replace: (fold, through) => {
        this.#fold = fold;
        this.#finishRebuild(through);
      },
    });
  }

  #ingestTail(tail: TimelineTail): void {
    this.#cursor = tail.cursor;
    if (tail.records.length === 0) return;
    const touched = new Set<RunId>();
    for (const record of tail.records) if (record.scope.kind === "run") touched.add(record.scope.runId);
    const events = projectionEvents(tail.records.filter(isProjectionSpan));
    for (const { event, line } of events) this.#fold.apply(event, line);
    if (touched.size > 0) this.#touched([...touched]);
  }

  #finishRebuild(cursor: number): void {
    this.#cursor = cursor;
    this.#generation += 1;
    this.#health = { state: "live" };
  }
}
