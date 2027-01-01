import { canonicalRunChildren, type YieldTurn } from "../queries/canonical-runs.js";
import { runStatePresentation } from "./run-state-presentation.js";
import type { DashboardDayWire, QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { ActivityReportWire } from "../../../models/dashboard/activity.js";
import type { Fingerprint } from "../../../rules/identity/ids.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { SpanEventWire } from "../../../models/events/span-wire.js";
import type { TimelineLine } from "../../storage/events/timeline-reader.js";
import type { DashboardBackgroundReadRequest, DashboardBackgroundReadResult } from "../../storage/sqlite/dashboard-background-read-worker.js";
import type { TimelineRepository } from "../../../models/events/timeline.js";
import { ProjectionDegradedError } from "../commands/refusals.js";
import type { ProjectedRunLogSnapshot, RunFoldRecord } from "./run-timeline-fold.js";
import { QueueAuthorityFold } from "./run-queue-projection/projection-authority-fold.js";
import { pollQueueBackground } from "./run-queue-projection/projection-background-poll.js";
import { readQueueActivity, type QueueActivityDeps } from "./run-queue-projection/projection-activity.js";
import { QueueDayCache } from "./run-queue-projection/projection-day-cache.js";
import {
  QueueDayReads,
  type DashboardDayLane,
  type DashboardDayRead,
  type DashboardDayReadOptions,
  type PublishedSurface,
} from "./run-queue-projection/projection-day-reads.js";
import { QueueLogs } from "./run-queue-projection/projection-logs.js";
import { QueuePublications } from "./run-queue-projection/projection-publications.js";
import { openQueueRowRead } from "./run-queue-projection/projection-row-reads.js";
import { projectQueueRow } from "./run-queue-projection/projection-rows.js";
import type {
  FoldCursor,
  ProjectionCursor,
  RunQueueProjectionChange,
  RunQueueProjectionHealth,
} from "./run-queue-projection/projection-types.js";
import { QueueWorkerAuthority, type WorkerBaseline } from "./run-queue-projection/projection-worker-authority.js";

export { decodeLaneDay, queueRowBasis } from "./run-queue-projection/projection-day-reads.js";
export type { DashboardDayLane, DashboardDayRead, QueuePatchBasis } from "./run-queue-projection/projection-day-reads.js";
export type { RunQueueProjectionChange, ServedSummaryQueries } from "./run-queue-projection/projection-types.js";
export type { RunFoldRecord } from "./run-timeline-fold.js";

interface RunQueueProjectionDeps extends QueueActivityDeps {
  readonly timeline: TimelineRepository;
  readonly stateRoot: string;
  readonly appVersion: string;
  readonly descriptorSetHash: Fingerprint;
  readonly scheduleRebuild?: (rebuild: () => void) => void;
  readonly dayLane?: DashboardDayLane;
  readonly replica?: true;
  readonly workerBaseline?: Exclude<WorkerBaseline, "eager">;
}

interface QueueState {
  deps: RunQueueProjectionDeps;
  fold: QueueAuthorityFold;
  logs: QueueLogs;
  workers: QueueWorkerAuthority;
  publications: QueuePublications;
  dayCache: QueueDayCache;
  dayReads: QueueDayReads;
  readonly publish: (change: RunQueueProjectionChange) => void;
}

let projectionOf: (queue: QueueAuthority) => QueueState;

class QueueAuthority {
  readonly #projection: QueueState;
  static {
    projectionOf = queue => queue.#projection;
  }

  readonly #listeners = new Set<(change: RunQueueProjectionChange) => void>();
  readonly #fold: QueueAuthorityFold;
  readonly #dayCache: QueueDayCache;
  readonly #workers: QueueWorkerAuthority;
  readonly #publications: QueuePublications;

  constructor(deps: RunQueueProjectionDeps) {
    const publish = (change: RunQueueProjectionChange) => {
      for (const listener of this.#listeners) listener(change);
    };
    this.#fold = new QueueAuthorityFold(deps, {
      changed: (runIds, evidenceRunIds) => {
        this.#dayCache.invalidate(runIds);
        for (const change of this.#publications.foldChanges(runIds, evidenceRunIds)) publish(change);
      },
      rebaseline: runs => this.#workers.rebaseline(deps.replica === true ? undefined : this.#publications.rebaseline(runs)),
      clearDays: () => this.#dayCache.clear(),
      reset: () => {
        this.#dayCache.clear();
        this.#publications.clear();
      },
      clearForeground: () => this.#workers.clearForeground(),
      restamp: (previous, next) => this.#dayCache.restamp(previous, next),
      emit: publish,
    });
    this.#dayCache = new QueueDayCache(deps, { cursor: () => this.#fold.cursor(), generation: () => this.#fold.generation() });
    const dayReads = new QueueDayReads(deps, {
      health: () => this.#fold.health(),
      baseline: () => this.#fold.baseline(),
      buildDay: (...args) => this.buildDashboardDayWire(...args),
      buildCount: () => this.#dayCache.buildCount(),
      foldCursor: position => this.#fold.foldCursor(position),
      whenFolded: (position, signal) => this.#fold.whenFolded(position, signal),
      recordPublishedDay: (day, surfaces) => this.#publications.recordDay(day, surfaces),
    });
    const logs = new QueueLogs(deps, runIds => publish({ kind: "runs", runIds, position: this.#fold.position() }));
    this.#workers = new QueueWorkerAuthority(deps, deps.workerBaseline);
    this.#publications = new QueuePublications(deps, this.#workers,
      { takeCursor: () => this.#fold.takeCursor(), position: () => this.#fold.position() });
    this.#projection = { deps, fold: this.#fold, logs, workers: this.#workers,
      publications: this.#publications, dayCache: this.#dayCache, dayReads, publish };
  }

  onChange(listener: (change: RunQueueProjectionChange) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  health(): RunQueueProjectionHealth {
    return this.#fold.health();
  }

  generation(): number {
    return this.#fold.generation();
  }

  descriptorSetHash(): Fingerprint {
    return this.#projection.deps.descriptorSetHash;
  }

  cursor(): ProjectionCursor {
    return this.#fold.cursor();
  }

  takeCursor(): ProjectionCursor {
    return this.#fold.takeCursor();
  }

  position(): number {
    return this.#fold.position();
  }

  ingestAuthority(): void {
    this.#fold.ingest();
  }

  rebuildFromAuthority(turn: YieldTurn): Promise<void>;
  rebuildFromAuthority(preloaded?: Parameters<QueueAuthorityFold["rebuild"]>[0]): ReturnType<QueueAuthorityFold["rebuild"]>;
  rebuildFromAuthority(input?: YieldTurn | Parameters<QueueAuthorityFold["rebuild"]>[0]): Promise<void> | ReturnType<QueueAuthorityFold["rebuild"]> {
    return typeof input === "function" ? this.#fold.rebuildInTurns(input) : this.#fold.rebuild(input);
  }

  buildDashboardDayWire(day: string, omitMonthCounts?: true): DashboardDayWire {
    const health = this.#fold.health();
    if (health.state === "degraded") {
      throw new ProjectionDegradedError(`the run/queue projection is degraded and refuses to serve counts: ${health.lastError ?? "unknown"}`);
    }
    return this.#dayCache.read(day, omitMonthCounts);
  }

}

class QueueUpdates extends QueueAuthority {
  logHealth(): RunQueueProjectionHealth {
    return projectionOf(this).logs.health();
  }

  logPosition(): number {
    return projectionOf(this).logs.position();
  }

  runFold(runId: string): RunFoldRecord | undefined {
    return projectionOf(this).logs.read(runId);
  }

  runLogSnapshot(runId: string): ProjectedRunLogSnapshot {
    return projectionOf(this).logs.snapshot(runId);
  }

  apply(event: SpanEventWire, line?: TimelineLine): void {
    projectionOf(this).logs.apply(event, line);
  }

  ingestFromTimeline(): void {
    projectionOf(this).logs.ingest();
  }

  pollBackground(read: (request: DashboardBackgroundReadRequest) => Promise<DashboardBackgroundReadResult>, nowMs: number,
    workerRevisionState?: () => { readUnchanged: boolean; startupUnchanged: boolean }): Promise<number | undefined> {
    const { logs, workers, fold, publications } = projectionOf(this);
    return pollQueueBackground({ read, nowMs, workerRevisionState, logs, workers,
      currentRunFacts: () => fold.health().state === "live" ? publications.currentFacts() : undefined,
      reconcile: () => this.reconcileWorkerAuthority() });
  }

  backgroundReadFailed(error: unknown): void {
    const { logs, workers } = projectionOf(this);
    logs.fail(error);
    workers.dropBackground();
    this.reconcileWorkerAuthority();
  }

  reconcileWorkerAuthority(): void {
    const { fold, workers, dayCache, publish } = projectionOf(this);
    if (fold.health().state === "degraded") return;
    try {
      if (!workers.changed()) return;
      if (!workers.hasBackground()) {
        this.#notify({ runIds: [], workerChanged: true });
        return;
      }
      dayCache.clear();
      publish({ kind: "snapshot", cursor: fold.takeCursor(), position: fold.position() });
    } catch (error) {
      fold.degrade(`worker authority reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  rebuildFromTimeline(): void {
    projectionOf(this).logs.rebuild();
  }

  refreshRun(runId: string): void {
    this.#notify({ runIds: [runId], workerChanged: false });
  }

  #notify(affected: { runIds: readonly string[]; workerChanged: boolean }): void {
    const { dayCache, deps, publications, publish } = projectionOf(this);
    if (affected.workerChanged) dayCache.clear();
    else dayCache.invalidate(affected.runIds);
    if (deps.replica === true) return;
    const changes = affected.workerChanged ? publications.workerChanges() : publications.commandChanges(affected.runIds);
    for (const change of changes) publish(change);
  }

}

export class RunQueueProjection extends QueueUpdates {
  foldCursor(position: number): FoldCursor {
    return projectionOf(this).fold.foldCursor(position);
  }

  whenFolded(position: number, signal?: AbortSignal): Promise<void> {
    return projectionOf(this).fold.whenFolded(position, signal);
  }

  recordPublishedDay(day: string, surfaces: readonly PublishedSurface[]): void {
    projectionOf(this).publications.recordDay(day, surfaces);
  }

  admission(run: RunRecord): ReturnType<typeof runStatePresentation>["admission"] {
    return runStatePresentation(run, projectionOf(this).deps.authority.runStateFacts).admission;
  }

  queueSurface(runId: string): QueueSurfaceWire | undefined {
    return this.queueSurfaces([runId])[0];
  }

  queueSurfaces(runIds: readonly string[]): readonly QueueSurfaceWire[] {
    const { deps } = projectionOf(this);
    const present = [...new Set(runIds)].filter(runId => {
      const existence = deps.reader.read(runId);
      return existence.state === "present" && existence.disposition === "live";
    });
    return deps.reader.withRunTreeSnapshot(present, runs => {
      const byId = new Map<string, RunRecord>(runs.map(run => [run.envelope.runId, run])), children = canonicalRunChildren(runs);
      const read = openQueueRowRead(deps, { runs });
      return runIds.flatMap(runId => {
        const run = byId.get(runId);
        return run === undefined ? [] : [projectQueueRow({ run, children: children.get(runId) ?? [], read, deps }).surface];
      });
    });
  }

  buildLaneDay(day: string, omitMonthCounts?: true): ReturnType<QueueDayReads["buildLaneDay"]> {
    return projectionOf(this).dayReads.buildLaneDay(day, omitMonthCounts);
  }

  processFactsChanged(): void {
    projectionOf(this).dayCache.clear();
  }

  requestDashboardDay(day: string, request: DashboardDayReadOptions = {}): DashboardDayRead | Promise<DashboardDayRead> {
    return projectionOf(this).dayReads.requestDashboardDay(day, request);
  }

  stampDay(day: string, read: DashboardDayRead, cursor: number): string {
    return projectionOf(this).dayReads.stampDay(day, read, cursor);
  }

  servedDashboardDay(day: string, request: Pick<DashboardDayReadOptions, "signal" | "slot"> = {}): Promise<string> {
    return projectionOf(this).dayReads.servedDashboardDay(day, request);
  }

  buildActivityReportWire(from: string, to: string): ActivityReportWire {
    const { fold, deps } = projectionOf(this);
    return readQueueActivity({ from, to, health: fold.health(), deps });
  }
}

export function createRunQueueProjection(deps: RunQueueProjectionDeps): RunQueueProjection {
  return new RunQueueProjection(deps);
}
