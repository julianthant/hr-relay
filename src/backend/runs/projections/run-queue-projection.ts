import { canonicalRunChildren } from "../queries/canonical-runs.js";
import { runStatePresentation } from "./run-state-presentation.js";
import type { DashboardDayWire, QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { ActivityReportWire } from "../../../models/dashboard/activity.js";
import type { Fingerprint } from "../../../rules/identity/ids.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { SpanEventWire } from "../../../models/events/types.js";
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
import { QueueWorkerAuthority } from "./run-queue-projection/projection-worker-authority.js";

export { decodeLaneDay, queueRowBasis } from "./run-queue-projection/projection-day-reads.js";
export type { DashboardDayLane, DashboardDayRead, QueuePatchBasis } from "./run-queue-projection/projection-day-reads.js";
export type { RunQueueProjectionChange, ServedSummaryQueries } from "./run-queue-projection/projection-types.js";
export type { RunFoldRecord } from "./run-timeline-fold.js";

interface RunQueueProjectionDeps extends QueueActivityDeps {
  readonly timeline: TimelineRepository;
  readonly stateRoot: string;
  readonly appVersion: string;
  /** One fingerprint over the registered descriptor set — ref workflow-model's skew tripwire. */
  readonly descriptorSetHash: Fingerprint;
  readonly scheduleRebuild?: (rebuild: () => void) => void;
  /** Builds the day on the navigation lane; without it the day is built here. */
  readonly dayLane?: DashboardDayLane;
  /** A lane's replica serves days and publishes nothing: an ingest only invalidates its cached days. */
  readonly replica?: true;
}

/** The Queue and Logs projection: it wires its private owners together and serves their reads and changes. */
export class RunQueueProjection {
  readonly #deps: RunQueueProjectionDeps;
  readonly #listeners = new Set<(change: RunQueueProjectionChange) => void>();
  readonly #fold: QueueAuthorityFold;
  readonly #dayCache: QueueDayCache;
  readonly #dayReads: QueueDayReads;
  readonly #logs: QueueLogs;
  readonly #workers: QueueWorkerAuthority;
  readonly #publications: QueuePublications;

  constructor(deps: RunQueueProjectionDeps) {
    this.#deps = deps;
    this.#fold = new QueueAuthorityFold(deps, {
      changed: runIds => {
        this.#dayCache.invalidate(runIds);
        for (const change of this.#publications.foldChanges(runIds)) this.#emit(change);
      },
      rebaseline: () => this.#workers.rebaseline(deps.replica === true ? undefined : this.#publications.rebaseline()),
      reset: () => {
        this.#dayCache.clear();
        this.#publications.clear();
      },
      clearForeground: () => this.#workers.clearForeground(),
      restamp: (previous, next) => this.#dayCache.restamp(previous, next),
      emit: change => this.#emit(change),
    });
    this.#dayCache = new QueueDayCache(deps, { cursor: () => this.#fold.cursor(), generation: () => this.#fold.generation() });
    this.#dayReads = new QueueDayReads(deps, {
      health: () => this.#fold.health(),
      baseline: () => this.#fold.baseline(),
      buildDay: day => this.buildDashboardDayWire(day),
      buildCount: () => this.#dayCache.buildCount(),
      foldCursor: position => this.#fold.foldCursor(position),
      whenFolded: (position, signal) => this.#fold.whenFolded(position, signal),
      recordPublishedDay: (day, surfaces) => this.#publications.recordDay(day, surfaces),
    });
    this.#logs = new QueueLogs(deps, runIds => this.#emit({ kind: "runs", runIds, position: this.#fold.position() }));
    this.#workers = new QueueWorkerAuthority(deps);
    this.#publications = new QueuePublications(deps, this.#workers,
      { takeCursor: () => this.#fold.takeCursor(), position: () => this.#fold.position() });
  }

  onChange(listener: (change: RunQueueProjectionChange) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  health(): RunQueueProjectionHealth {
    return this.#fold.health();
  }

  logHealth(): RunQueueProjectionHealth {
    return this.#logs.health();
  }

  generation(): number {
    return this.#fold.generation();
  }

  descriptorSetHash(): Fingerprint {
    return this.#deps.descriptorSetHash;
  }

  cursor(): ProjectionCursor {
    return this.#fold.cursor();
  }

  /** Advance the sequence for one envelope and name its cursor. */
  takeCursor(): ProjectionCursor {
    return this.#fold.takeCursor();
  }

  /** The authority change position published by the Queue observer. */
  position(): number {
    return this.#fold.position();
  }

  logPosition(): number {
    return this.#logs.position();
  }

  runFold(runId: string): RunFoldRecord | undefined {
    return this.#logs.read(runId);
  }

  runLogSnapshot(runId: string): ProjectedRunLogSnapshot {
    return this.#logs.snapshot(runId);
  }

  apply(event: SpanEventWire, line?: TimelineLine): void {
    this.#logs.apply(event, line);
  }

  ingestFromTimeline(): void {
    this.#logs.ingest();
  }

  ingestAuthority(): void {
    this.#fold.ingest();
  }

  pollBackground(read: (request: DashboardBackgroundReadRequest) => Promise<DashboardBackgroundReadResult>, nowMs: number,
    workerRevisionState?: () => { readUnchanged: boolean; startupUnchanged: boolean }): Promise<number | undefined> {
    return pollQueueBackground({ read, nowMs, workerRevisionState, logs: this.#logs, workers: this.#workers,
      currentRunFacts: () => this.#fold.health().state === "live" ? this.#publications.currentFacts() : undefined,
      reconcile: () => this.reconcileWorkerAuthority() });
  }

  backgroundReadFailed(error: unknown): void {
    this.#logs.fail(error);
    this.#workers.dropBackground();
    this.reconcileWorkerAuthority();
  }

  // Reconcile live leases independently of span ingestion; lifecycle changes need not emit spans.
  reconcileWorkerAuthority(): void {
    if (this.#fold.health().state === "degraded") return;
    try {
      if (!this.#workers.changed()) return;
      if (!this.#workers.hasBackground()) {
        this.#notify({ runIds: [], workerChanged: true });
        return;
      }
      this.#dayCache.clear();
      this.#emit({ kind: "snapshot", cursor: this.#fold.takeCursor(), position: this.#fold.position() });
    } catch (error) {
      this.#fold.degrade(`worker authority reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Worker authority can publish a run's new status before its spans arrive. */
  recordPublishedDay(day: string, surfaces: readonly PublishedSurface[]): void {
    this.#publications.recordDay(day, surfaces);
  }

  /** Rebuild log presentation from its own retained events. */
  rebuildFromTimeline(): void {
    this.#logs.rebuild();
  }

  rebuildFromAuthority(): void {
    this.#fold.rebuild();
  }

  refreshRun(runId: string): void {
    this.#notify({ runIds: [runId], workerChanged: false });
  }

  /** Who started the run and the title it was queued under, from its admission fact. */
  admission(run: RunRecord): ReturnType<typeof runStatePresentation>["admission"] {
    return runStatePresentation(run, this.#deps.authority.runStateFacts).admission;
  }

  queueSurface(runId: string): QueueSurfaceWire | undefined {
    return this.queueSurfaces([runId])[0];
  }

  queueSurfaces(runIds: readonly string[]): readonly QueueSurfaceWire[] {
    const present = [...new Set(runIds)].filter(runId => {
      const existence = this.#deps.reader.read(runId);
      return existence.state === "present" && existence.disposition === "live";
    });
    return this.#deps.reader.withRunTreeSnapshot(present, runs => {
      const byId = new Map<string, RunRecord>(runs.map(run => [run.envelope.runId, run])), children = canonicalRunChildren(runs);
      const read = openQueueRowRead(this.#deps, { runs });
      return runIds.flatMap(runId => {
        const run = byId.get(runId);
        return run === undefined ? [] : [projectQueueRow({ run, children: children.get(runId) ?? [], read, deps: this.#deps }).surface];
      });
    });
  }

  #emit(change: RunQueueProjectionChange): void {
    for (const listener of this.#listeners) listener(change);
  }

  /** Publishes day changes and reports which runs they carried. A snapshot carries every run. */
  #notify(affected: { runIds: readonly string[]; workerChanged: boolean }): void {
    if (affected.workerChanged) this.#dayCache.clear();
    else this.#dayCache.invalidate(affected.runIds);
    if (this.#deps.replica === true) return;
    for (const change of this.#publications.changes(affected.runIds, affected.workerChanged)) this.#emit(change);
  }

  buildDashboardDayWire(day: string): DashboardDayWire {
    const health = this.#fold.health();
    if (health.state === "degraded") {
      throw new ProjectionDegradedError(`the run/queue projection is degraded and refuses to serve counts: ${health.lastError ?? "unknown"}`);
    }
    return this.#dayCache.read(day);
  }

  /**
   * The cursor that names main's fold at the lane's position `T`. A batched fold that passed `T` names the cursor before
   * that batch, so its envelopes replay above the baseline. `ahead` until main folds `T`; `evicted` once its marks are gone.
   */
  foldCursor(position: number): FoldCursor {
    return this.#fold.foldCursor(position);
  }

  /** Settles once main's fold has reached `position`; a rebuild that moves past it also settles it. */
  whenFolded(position: number, signal?: AbortSignal): Promise<void> {
    return this.#fold.whenFolded(position, signal);
  }

  buildLaneDay(day: string): ReturnType<QueueDayReads["buildLaneDay"]> {
    return this.#dayReads.buildLaneDay(day);
  }

  /** A lane replica's days were built with the process facts main sent before; none of them is served again. */
  processFactsChanged(): void {
    this.#dayCache.clear();
  }

  requestDashboardDay(day: string, request: DashboardDayReadOptions = {}): DashboardDayRead | Promise<DashboardDayRead> {
    return this.#dayReads.requestDashboardDay(day, request);
  }

  stampDay(day: string, read: DashboardDayRead, cursor: number): string {
    return this.#dayReads.stampDay(day, read, cursor);
  }

  servedDashboardDay(day: string, request: Omit<DashboardDayReadOptions, "initialSnapshot"> = {}): Promise<string> {
    return this.#dayReads.servedDashboardDay(day, request);
  }

  buildActivityReportWire(from: string, to: string): ActivityReportWire {
    return readQueueActivity({ from, to, health: this.#fold.health(), deps: this.#deps });
  }
}

export function createRunQueueProjection(deps: RunQueueProjectionDeps): RunQueueProjection {
  return new RunQueueProjection(deps);
}
