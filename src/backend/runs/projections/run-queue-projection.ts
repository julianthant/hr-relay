import { setImmediate as yieldTurn } from "node:timers/promises";
import { isQueueTopLevel } from "../../../models/dashboard/queue-parent.js";
import { canonicalRunChildren, listCanonicalRuns } from "../queries/canonical-runs.js";
import { runStatePresentation } from "./run-state-presentation.js";
import { z } from "zod";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import type { DashboardDayWire, QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { ActivityReportWire } from "../../../models/dashboard/activity.js";
import { DashboardDayPatchSchema } from "../../../models/dashboard/subscription.js";
import {
  ProjectionCursorSchema,
  type Fingerprint,
  type BrowserSystemId,
  type IsoInstant,
  type RunId,
} from "../../../rules/identity/ids.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import type { SpanEventWire } from "../../../models/events/types.js";
import type { TimelineLine } from "../../storage/events/timeline-reader.js";
import type { DashboardBackgroundReadRequest, DashboardBackgroundReadResult } from "../../storage/sqlite/dashboard-background-read-worker.js";
import type { TimelineRepository } from "../../../models/events/timeline.js";
import { readTimelineRecords, timelineSpanLocation } from "../../storage/events/timeline-reader.js";
import { ProjectionDegradedError } from "../commands/refusals.js";
import { RunTimelineFold, type ProjectedRunLogSnapshot, type RunFoldRecord } from "./run-timeline-fold.js";
import { readQueueActivity, type QueueActivityDeps } from "./run-queue-projection/projection-activity.js";
import { QueueDayCache } from "./run-queue-projection/projection-day-cache.js";
import {
  QueueDayReads,
  type DashboardDayLane,
  type DashboardDayRead,
  type DashboardDayReadOptions,
  type PublishedSurface,
} from "./run-queue-projection/projection-day-reads.js";
import { openQueueRowRead, type QueueRowRead } from "./run-queue-projection/projection-row-reads.js";
import { projectQueueRow } from "./run-queue-projection/projection-rows.js";
import type { FoldCursor, RunQueueProjectionHealth } from "./run-queue-projection/projection-types.js";

export { decodeLaneDay, queueRowBasis } from "./run-queue-projection/projection-day-reads.js";
export type { DashboardDayLane, DashboardDayRead, QueuePatchBasis } from "./run-queue-projection/projection-day-reads.js";
export type { ServedSummaryQueries } from "./run-queue-projection/projection-types.js";
export type { ProjectedRunLogEntry, ProjectedRunLogSnapshot, RunFoldRecord } from "./run-timeline-fold.js";

export interface RunQueueProjectionDeps extends QueueActivityDeps {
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

/** One ingest of main's fold: the timeline position it reached and the cursor before and after its envelopes. */
interface FoldMark { readonly position: number; readonly before: number; after: number }
const FOLD_MARK_LIMIT = 1024;

type ProjectionCursor = z.infer<typeof ProjectionCursorSchema>;

export type RunQueueProjectionChange =
  | { readonly kind: "patch"; readonly cursor: ProjectionCursor; readonly position: number; readonly day: string; readonly patch: z.infer<typeof DashboardDayPatchSchema> }
  | { readonly kind: "snapshot"; readonly cursor: ProjectionCursor; readonly position: number;
      readonly statusCandidate?: { readonly day: string; readonly replacement: QueueSurfaceWire } }
  | { readonly kind: "generation"; readonly cursor: ProjectionCursor }
  /** Runs whose timeline records an ingest folded, notes included, that no patch or snapshot of that ingest carried. */
  | { readonly kind: "runs"; readonly runIds: readonly RunId[]; readonly position: number };

interface CanonicalProjectionSnapshot {
  readonly runs: readonly RunRecord[];
  readonly byId: ReadonlyMap<string, RunRecord>;
  readonly children: ReadonlyMap<string, readonly RunRecord[]>;
}

const PROJECTION_SPAN_TYPES = [
  "run.queued", "run.claimed", "run.requeued", "span.started", "span.ended",
  "gate.opened", "gate.resolved", "transaction.fenced", "data.observed",
] satisfies SpanEventWire["t"][];

const PROJECTION_SPAN_TYPE_SET: ReadonlySet<string> = new Set(PROJECTION_SPAN_TYPES);

function isProjectionSpan(record: ReturnType<typeof readTimelineRecords>["records"][number]): boolean {
  return record.payload.kind === "span" && PROJECTION_SPAN_TYPE_SET.has(record.payload.event.t);
}

function projectionEvents(records: ReturnType<typeof readTimelineRecords>["records"]) {
  return records.map(record => {
    if (record.payload.kind !== "span" || record.payload.event.t === "transaction.previewed") {
      throw new ProjectionDegradedError("unexpected projection timeline kind");
    }
    const event = record.payload.event;
    return { event, line: timelineSpanLocation(record) };
  });
}

interface BackgroundWorkerFacts {
  fingerprint: string;
  slotWorkflows: DashboardBackgroundReadResult["workers"]["slotWorkflows"];
  leases: Map<string, { system: BrowserSystemId; since: IsoInstant }[]>;
}

const BACKGROUND_PAGE_SIZE = 32;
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

/* ── the projection ──────────────────────────────────────────────────────── */

export class RunQueueProjection {
  readonly #deps: RunQueueProjectionDeps;
  #foldState = new RunTimelineFold();
  readonly #listeners = new Set<(change: RunQueueProjectionChange) => void>();
  readonly #notifiedRows = new Map<string, { status: QueueSurfaceWire["status"]; surface?: string }>();
  readonly #dayCache: QueueDayCache;
  readonly #dayReads: QueueDayReads;

  #timelineCursor = 0;
  #authorityPosition = 0;

  #workerAuthorityFingerprint: string;
  #backgroundWorkers?: BackgroundWorkerFacts;
  #foregroundSnapshot?: { fingerprint: string };
  #publishedBatchVersions: ReadonlyMap<string, number> = new Map();
  #storedCanonical: { key: number; storeJson: string; claimedIds: readonly string[]; batches: readonly { sessionId: string; version: number }[] } | undefined;
  /** One step per emitted envelope; the projection is the only owner of the sequence. */
  #cursorValue = 1;
  #generationValue: number;
  #health: RunQueueProjectionHealth = { state: "live" };
  #logHealth: RunQueueProjectionHealth = { state: "live" };
  #logGeneration = 1;
  #rebuildScheduled = false;
  #foldMarks: FoldMark[] = [{ position: 0, before: 1, after: 1 }];
  #foldMarksEvicted = false;
  readonly #foldWaiters = new Set<{ readonly position: number; readonly resolve: () => void }>();

  constructor(deps: RunQueueProjectionDeps) {
    this.#deps = deps;
    this.#generationValue = Math.max(1, Math.trunc(deps.clock.nowMs()));
    this.#dayCache = new QueueDayCache(deps, { cursor: () => this.cursor(), generation: () => this.#generationValue });
    this.#dayReads = new QueueDayReads(deps, {
      health: () => this.#health,
      baseline: () => ({ generation: this.#generationValue, cursor: this.#cursorValue, position: this.#authorityPosition }),
      buildDay: day => this.buildDashboardDayWire(day),
      buildCount: () => this.#dayCache.buildCount(),
      foldCursor: position => this.foldCursor(position),
      whenFolded: (position, signal) => this.whenFolded(position, signal),
      recordPublishedDay: (day, surfaces) => this.recordPublishedDay(day, surfaces),
    });
    this.#workerAuthorityFingerprint = this.#captureSharedAuthorityFingerprint();
  }

  onChange(listener: (change: RunQueueProjectionChange) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  health(): RunQueueProjectionHealth {
    return this.#health;
  }

  logHealth(): RunQueueProjectionHealth {
    return this.#logHealth;
  }

  generation(): number {
    return this.#generationValue;
  }

  descriptorSetHash(): Fingerprint {
    return this.#deps.descriptorSetHash;
  }

  cursor(): ProjectionCursor {
    return ProjectionCursorSchema.parse(`pc:${String(this.#cursorValue)}`);
  }

  /** Advance the sequence for one envelope and name its cursor. */
  takeCursor(): ProjectionCursor {
    const previous = this.cursor();
    this.#cursorValue += 1;
    const next = this.cursor();
    // A minted cursor changes no row; a cached day stays current and is restamped when served.
    this.#dayCache.restamp(previous, next);
    return next;
  }

  /** The authority change position published by the Queue observer. */
  position(): number {
    return this.#authorityPosition;
  }

  logPosition(): number {
    return this.#timelineCursor;
  }

  runFold(runId: string): RunFoldRecord | undefined {
    return this.#foldState.read(runId);
  }

  runLogSnapshot(runId: string): ProjectedRunLogSnapshot {
    if (this.#logHealth.state === "degraded") {
      throw new ProjectionDegradedError(
        `the log projection is degraded and refuses to serve observed logs: ${this.#logHealth.lastError ?? "unknown"}`,
      );
    }
    return this.#foldState.logSnapshot(runId, this.#logGeneration);
  }


  apply(event: SpanEventWire, line?: TimelineLine): void {
    try {
      this.#foldState.apply(event, line);
    } catch (error) {
      this.#logHealth = { state: "degraded", lastError: `projection apply failed for ${event.t}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }


  ingestFromTimeline(): void {
    if (this.#logHealth.state === "degraded") {
      this.rebuildFromTimeline();
      return;
    }
    try {
      this.#ingestTail(readTimelineRecords(this.#deps.timeline, this.#timelineCursor, undefined,
        this.#deps.replica === true ? PROJECTION_SPAN_TYPES : undefined));
    } catch (error) {
      this.#logHealth = { state: "degraded", lastError: `timeline ingest failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  ingestAuthority(): void {
    if (this.#health.state === "degraded") {
      this.#scheduleRebuild();
      return;
    }
    const before = this.#cursorValue;
    try {
      this.#deps.reader.withRunTreeSnapshot([], () => {
        const change = this.#deps.authority.runStateFacts.changes(this.#authorityPosition);
        if (change.position === this.#authorityPosition) return;
        if (change.runIds === null) {
          this.rebuildFromAuthority();
          return;
        }
        this.#authorityPosition = change.position;
        if (change.runIds.length > 0 && this.#deps.replica !== true) this.#notify({ runIds: change.runIds, workerChanged: false });
      });
      this.#markFold(before);
    } catch (error) {
      this.#degrade(`authority ingest failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Records where this ingest left the fold, and wakes the reads waiting for it. */
  #markFold(before: number): void {
    const last = this.#foldMarks.at(-1);
    // A later ingest at the same position mints above the mark: those envelopes are not part of reaching it.
    if (last === undefined || last.position < this.#authorityPosition) {
      this.#foldMarks.push({ position: this.#authorityPosition, before, after: this.#cursorValue });
      if (this.#foldMarks.length > FOLD_MARK_LIMIT) { this.#foldMarks.shift(); this.#foldMarksEvicted = true; }
    }
    for (const waiter of [...this.#foldWaiters]) {
      if (waiter.position > this.#authorityPosition) continue;
      this.#foldWaiters.delete(waiter);
      waiter.resolve();
    }
  }

  #ingestTail(tail: ReturnType<typeof readTimelineRecords>): void {
    this.#timelineCursor = tail.cursor;
    if (tail.records.length === 0) return;
    const touched = new Set<RunId>();
    for (const record of tail.records) if (record.scope.kind === "run") touched.add(record.scope.runId);
    const events = projectionEvents(tail.records.filter(isProjectionSpan));
    for (const { event, line } of events) this.#foldState.apply(event, line);
    if (touched.size > 0) this.#emit({ kind: "runs", runIds: [...touched], position: this.#authorityPosition });
  }

  async pollBackground(read: (request: DashboardBackgroundReadRequest) => Promise<DashboardBackgroundReadResult>, nowMs: number,
    workerRevisionState?: () => { readUnchanged: boolean; startupUnchanged: boolean }): Promise<number | undefined> {
    const generation = this.#logGeneration, rebuilding = this.#logHealth.state === "degraded";
    const first = this.#backgroundWorkers === undefined;
    const foregroundAtRead = this.#foregroundSnapshot;
    const workerFactsCurrent = () => (this.#foregroundSnapshot === undefined || this.#foregroundSnapshot === foregroundAtRead)
      && workerRevisionState?.().readUnchanged !== false;
    const after = rebuilding ? 0 : this.#timelineCursor;
    const request = { limit: BACKGROUND_PAGE_SIZE, nowMs, ...(rebuilding ? { spanTypes: PROJECTION_SPAN_TYPES } : {}) };
    const current = () => generation === this.#logGeneration && rebuilding === (this.#logHealth.state === "degraded");
    let page = await read({ ...request, after });
    const { through } = page;
    const workers: BackgroundWorkerFacts = { fingerprint: page.workers.fingerprint, slotWorkflows: [], leases: new Map() };
    const batches = new Map<string, number>();
    const replay: (IterableIterator<ProjectionEvent> | undefined)[] = [];
    let expiry = Infinity, moreWorkerFacts = true;
    for (;;) {
      if (!current()) return undefined;
      if (moreWorkerFacts) {
        workers.slotWorkflows.push(...page.workers.slotWorkflows);
        for (const batch of page.workers.batchVersions) batches.set(batch.sessionId, batch.version);
        for (const lease of page.workers.heldDuoLeases) {
          expiry = Math.min(expiry, Date.parse(lease.expiresAt));
          const leases = workers.leases.get(lease.workerId) ?? [];
          leases.push({ system: lease.system, since: lease.since });
          workers.leases.set(lease.workerId, leases);
        }
        moreWorkerFacts = page.workers.next !== null;
        // A timeline snapshot carries worker state too. Capture its admitted fingerprint before publishing it.
        if (!moreWorkerFacts && !rebuilding && workerFactsCurrent()) this.#backgroundWorkers = workers;
      }
      if (rebuilding && page.records.length > 0) {
        let events: IterableIterator<ProjectionEvent> = projectionEvents(page.records).sort(compareEvents).values();
        let level = 0;
        for (const previous of replay) {
          if (previous === undefined) break;
          events = mergeReplayPages(previous, events);
          replay[level++] = undefined;
        }
        replay[level] = events;
      } else if (!rebuilding && page.cursor > this.#timelineCursor) {
        // A synchronous command may already have consumed part or all of this page.
        this.#ingestTail({ records: page.records.filter(row => row.cursor > this.#timelineCursor), cursor: page.cursor });
      }
      if (page.cursor >= through && !moreWorkerFacts) break;
      const workerCursor = moreWorkerFacts ? page.workers.next : null;
      page = await read({ ...request, after: page.cursor, through, ...(workerCursor === null ? {} : { workerCursor }) });
    }
    const rebuilt = rebuilding ? new RunTimelineFold() : undefined;
    if (rebuilt !== undefined) {
      const ordered = replay.reduce<IterableIterator<ProjectionEvent> | undefined>((left, right) =>
        left === undefined ? right : right === undefined ? left : mergeReplayPages(left, right), undefined);
      let count = 0;
      for (const { event, line } of ordered ?? []) {
        rebuilt.apply(event, line);
        if (++count % BACKGROUND_PAGE_SIZE === 0) {
          await yieldTurn();
          if (!current()) return undefined;
        }
      }
    }
    // Fold the timeline even when a concurrent commit requires a fresh read of worker authority.
    if (!rebuilding && !workerFactsCurrent()) return undefined;
    this.#publishedBatchVersions = batches;
    if (rebuilt !== undefined) {
      this.#backgroundWorkers = workers;
      this.#foldState = rebuilt;
      this.#finishLogRebuild(through);
      this.reconcileWorkerAuthority();
    } else {
      // The worker uses a different fingerprint format. Only rebaseline silently when the startup facts still match.
      if (first && workerRevisionState?.().startupUnchanged === true) this.#workerAuthorityFingerprint = this.#captureSharedAuthorityFingerprint();
      // Commands can publish the same authority before the worker catches up.
      const foreground = this.#foregroundSnapshot;
      this.#foregroundSnapshot = undefined;
      if (foreground !== undefined) {
        const fingerprint = this.#captureSharedAuthorityFingerprint();
        if (fingerprint !== this.#workerAuthorityFingerprint && this.#deps.reader.withRunTreeSnapshot([], () =>
          this.#captureSharedAuthorityFingerprint(undefined, true)) === foreground.fingerprint) this.#workerAuthorityFingerprint = fingerprint;
      }
      this.reconcileWorkerAuthority();
    }
    return expiry;
  }

  backgroundReadFailed(error: unknown): void {
    this.#logHealth = { state: "degraded", lastError: `timeline background read failed: ${error instanceof Error ? error.message : String(error)}` };
    this.#backgroundWorkers = undefined;
    this.reconcileWorkerAuthority();
  }

  // Reconcile live leases independently of span ingestion; lifecycle changes need not emit spans.
  reconcileWorkerAuthority(): void {
    if (this.#health.state === "degraded") return;
    try {
      const fingerprint = this.#captureSharedAuthorityFingerprint();
      if (fingerprint === this.#workerAuthorityFingerprint) return;
      this.#workerAuthorityFingerprint = fingerprint;
      if (this.#backgroundWorkers === undefined) {
        this.#notify({ runIds: [], workerChanged: true });
        return;
      }
      this.#dayCache.clear();
      this.#publishBackgroundSnapshot();
    } catch (error) {
      this.#degrade(`worker authority reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }


  #publishBackgroundSnapshot(): void {
    this.#emit({ kind: "snapshot", cursor: this.takeCursor(), position: this.#authorityPosition });
  }

  /** Worker authority can publish a run's new status before its spans arrive. */
  recordPublishedDay(day: string, surfaces: readonly PublishedSurface[]): void {
    for (const { runId, status, startedAt } of surfaces) {
      const previous = this.#notifiedRows.get(runId);
      if (previous?.status !== status && searchPartitionDay(new Date(startedAt)) === day) {
        this.#notifiedRows.set(runId, { status });
      }
    }
  }

  #degrade(lastError: string): void {
    this.#health = { state: "degraded", lastError };
    this.#scheduleRebuild();
  }

  #scheduleRebuild(): void {
    if (this.#rebuildScheduled) return;
    this.#rebuildScheduled = true;
    const schedule = this.#deps.scheduleRebuild ?? ((rebuild: () => void): void => rebuild());
    schedule(() => {
      try {
        if (this.#health.state === "degraded") this.rebuildFromAuthority();
      } finally {
        this.#rebuildScheduled = false;
      }
    });
  }


  /** Rebuild log presentation from its own retained events. */
  rebuildFromTimeline(): void {
    try {
      const whole = readTimelineRecords(this.#deps.timeline, 0, undefined, PROJECTION_SPAN_TYPES);
      const events = projectionEvents(whole.records).sort(compareEvents);
      this.#foldState = new RunTimelineFold();
      for (const { event, line } of events) this.#foldState.apply(event, line);
      this.#finishLogRebuild(whole.cursor);
    } catch (error) {
      this.#logHealth = {
        state: "degraded",
        lastError: `timeline rebuild failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }


  #finishLogRebuild(cursor: number): void {
    this.#timelineCursor = cursor;
    this.#logGeneration += 1;
    this.#logHealth = { state: "live" };
  }

  rebuildFromAuthority(): void {
    try {
      this.#deps.reader.withRunTreeSnapshot([], () => {
        this.#authorityPosition = this.#deps.authority.runStateFacts.changes().position;
        this.#workerAuthorityFingerprint = this.#captureSharedAuthorityFingerprint();
      });
    } catch (error) {
      this.#health = { state: "degraded", lastError: `authority rebuild failed: ${error instanceof Error ? error.message : String(error)}` };
      return;
    }
    this.#dayCache.clear();
    this.#notifiedRows.clear();
    this.#generationValue = Math.max(this.#generationValue + 1, Math.trunc(this.#deps.clock.nowMs()));
    this.#cursorValue = 1;
    this.#foldMarks = [{ position: this.#authorityPosition, before: 1, after: 1 }];
    this.#foldMarksEvicted = false;
    this.#health = { state: "live" };
    this.#foregroundSnapshot = undefined;
    this.#emit({ kind: "generation", cursor: this.cursor() });
    // Every read waiting on the old generation's fold settles; its reader sees the generation moved.
    for (const waiter of this.#foldWaiters) waiter.resolve();
    this.#foldWaiters.clear();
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
      const context = openQueueRowRead(this.#deps, { runs });
      return runIds.flatMap(runId => {
        const run = byId.get(runId);
        return run === undefined ? [] : [this.#surface(run, children.get(runId) ?? [], context)];
      });
    });
  }

  #canonicalSnapshot(): CanonicalProjectionSnapshot {
    const runs = listCanonicalRuns(this.#deps.reader, "live");
    return { runs, byId: new Map(runs.map((run) => [run.envelope.runId, run])), children: canonicalRunChildren(runs) };
  }

  #emit(change: RunQueueProjectionChange): void {
    for (const listener of this.#listeners) listener(change);
  }

  /** Publishes day changes and reports which runs they carried. A snapshot carries every run. */
  #notify(affected: { runIds: readonly string[]; workerChanged: boolean }): void {
    if (affected.workerChanged) this.#dayCache.clear();
    else this.#dayCache.invalidate(affected.runIds);
    if (this.#deps.replica === true) return;
    const publications = this.#deps.reader.withRunTreeSnapshot([], () => {
      const patches: { day: string; patch: z.infer<typeof DashboardDayPatchSchema> }[] = [];
      let snapshotNeeded = affected.workerChanged;
      let batchPresentationChanged = false;
      let crossDayMembersChanged = false;
      let statusCandidate: { day: string; replacement: QueueSurfaceWire } | undefined;
      const snapshot = this.#canonicalSnapshot();
      const { byId, children } = snapshot;
      const context = openQueueRowRead(this.#deps, { runs: snapshot.runs });
      const affectedIds = new Set(affected.runIds);
      for (const runId of affected.runIds) {
        const path = new Set<string>();
        let current = byId.get(runId);
        while (current?.envelope.parent !== undefined) {
          if (path.has(current.envelope.runId)) throw new ProjectionDegradedError("delegation-ancestry-cycle");
          path.add(current.envelope.runId);
          affectedIds.add(current.envelope.parent.runId);
          current = byId.get(current.envelope.parent.runId);
        }
      }
      for (const runId of [...affectedIds]) for (const child of children.get(runId) ?? []) affectedIds.add(child.envelope.runId);
      for (const runId of affectedIds) {
        const authority = byId.get(runId);
        const previous = this.#notifiedRows.get(runId);
        const previousStatus = previous?.status;

        if (authority === undefined) {
          if (previousStatus !== undefined) {
            this.#notifiedRows.delete(runId);
            snapshotNeeded = true;
          }
          continue;
        }
        const day = searchPartitionDay(new Date(authority.envelope.enqueuedAt));
        const replacement = this.#surface(authority, children.get(runId) ?? [], context);
        const batch = replacement.session;
        if (batch.state === "present" && batch.presentation !== undefined
          && this.#publishedBatchVersions.get(batch.sessionId) !== batch.presentation.version) {
          // A row refresh can beat the poll. Its batch facts must move together
          // for all members, never leak a new revision through one row patch.
          batchPresentationChanged = true;
          snapshotNeeded = true;
        }
        const countNeutral = !isQueueTopLevel(replacement)
          ? previousStatus !== undefined
          : previousStatus === replacement.status;
        const surface = JSON.stringify(replacement);
        this.#notifiedRows.set(runId, { status: replacement.status, surface });
        if (previous?.surface === surface) continue;
        let holder = authority;
        while (holder.envelope.parent !== undefined) {
          if (context.parentFact(holder)?.visibility === "linked") break;
          const parent = byId.get(holder.envelope.parent.runId);
          if (parent === undefined) throw new ProjectionDegradedError("queue-parent-source-unavailable");
          if (searchPartitionDay(new Date(parent.envelope.enqueuedAt)) !== day) crossDayMembersChanged = true;
          holder = parent;
        }
        if (crossDayMembersChanged) snapshotNeeded = true;
        if (!countNeutral) {
          snapshotNeeded = true;
          if (isQueueTopLevel(replacement) && affectedIds.size === 1) statusCandidate = { day, replacement };
          continue;
        }
        patches.push({
          day,
          patch: DashboardDayPatchSchema.parse({
            operation: "replace-queue-surface",
            target: { runId, rowRevision: replacement.rowRevision },
            replacement,
          }),
        });
      }
      const snapshotOnly = batchPresentationChanged || crossDayMembersChanged || patches.length > 1;
      if (snapshotOnly) snapshotNeeded = true;
      if (snapshotNeeded) {
        this.#workerAuthorityFingerprint = this.#captureSharedAuthorityFingerprint(snapshot.runs);
        this.#foregroundSnapshot = { fingerprint: this.#backgroundWorkers === undefined
          ? this.#workerAuthorityFingerprint : this.#captureSharedAuthorityFingerprint(snapshot.runs, true) };
      }
      // Each emitted change takes its own cursor, in emission order.
      const position = this.#authorityPosition;
      const changes: RunQueueProjectionChange[] = snapshotOnly ? []
        : patches.map(patch => ({ kind: "patch" as const, cursor: this.takeCursor(), position, ...patch }));
      if (snapshotNeeded) changes.push({ kind: "snapshot", cursor: this.takeCursor(), position,
        ...(!snapshotOnly && !affected.workerChanged && statusCandidate !== undefined ? { statusCandidate } : {}) });
      return changes;
    });
    for (const change of publications) this.#emit(change);
  }

  /** Capture shared authority at a snapshot/reconcile boundary, including the batch revisions row patches may expose. */
  #captureSharedAuthorityFingerprint(canonicalRuns?: readonly RunRecord[], foreground = false): string {
    const facts = foreground ? undefined : this.#backgroundWorkers;
    if (facts !== undefined) {
      const members = this.#deps.authority.workerMembers?.().map(view => ({
        workerId: view.member.workerId, lifetimeId: view.lifetimeId, version: view.version,
        duoLeases: facts.leases.get(view.member.workerId) ?? [],
      }));
      const startupPending = facts.slotWorkflows.filter(workflow => this.#deps.authority.workerStartupPending?.(workflow));
      return JSON.stringify([facts.fingerprint, members, startupPending]);
    }
    const key = this.#deps.authority.changeKey?.();
    const stored = canonicalRuns === undefined && key !== undefined && this.#storedCanonical?.key === key ? this.#storedCanonical : undefined;
    let built: { storeJson: string; claimedIds: readonly string[]; batches: readonly { sessionId: string; version: number }[] } | undefined = stored;
    if (built === undefined) {
      const source = canonicalRuns ?? listCanonicalRuns(this.#deps.reader, "live");
      const pools = this.#deps.authority.listWorkerPools().map((pool) => ({
        workflowId: pool.workflow,
        desiredWorkers: pool.desiredWorkers,
        version: pool.version,
        plannedBy: pool.plannedBy,
        plannedAt: pool.plannedAt,
      }));
      const batches = this.#deps.authority.listRunBatches().map(({ sessionId, version }) => ({ sessionId, version })).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
      const runs = source.map((run) => ({
        envelope: run.envelope, displayName: run.displayName, runNumber: run.runNumber,
        sessionId: run.sessionId, appVersion: run.appVersion,
        lifecycle: run.lifecycle.state === "claimed" || run.lifecycle.state === "validating" || run.lifecycle.state === "running"
          ? { ...run.lifecycle, heartbeatAt: undefined } : run.lifecycle,
        cancelRequested: run.cancelRequested,
        // Served step interrupts change with the pause request and the write fence.
        pause: run.pause,
      }));
      built = { storeJson: JSON.stringify({ pools, batches, runs }), claimedIds: source.filter((run) => runClaim(run) !== undefined).map((run) => run.envelope.runId), batches };
      if (key !== undefined) this.#storedCanonical = { key, ...built };
    }
    const workers = this.#deps.authority.workerMembers?.().map(view => ({ workerId: view.member.workerId, lifetimeId: view.lifetimeId, version: view.version,
      duoLeases: this.#deps.authority.heldDuoLeases?.(view.member.workerId) }));
    const writeInFlight = built.claimedIds.map((id) => [id, this.#deps.authority.writeInFlight?.(id)]);
    const members = this.#deps.authority.listWorkerSlots?.();
    const startupPending = [...new Set(members?.map(member => member.workflow))].filter(workflowId => this.#deps.authority.workerStartupPending?.(workflowId) === true);
    const samples = this.#deps.authority.listSampleWorkerSlots?.();
    const fingerprint = JSON.stringify({ members, samples, workers, writeInFlight, startupPending }) + built.storeJson;
    const batches = built.batches;
    if (!foreground || canonicalRuns !== undefined) this.#publishedBatchVersions = new Map(batches.map(({ sessionId, version }) => [sessionId, version]));
    return fingerprint;
  }

  #surface(run: RunRecord, children: readonly RunRecord[], read: QueueRowRead): QueueSurfaceWire {
    return projectQueueRow({ run, children, read, deps: this.#deps }).surface;
  }

  buildDashboardDayWire(day: string): DashboardDayWire {
    if (this.#health.state === "degraded") {
      throw new ProjectionDegradedError(`the run/queue projection is degraded and refuses to serve counts: ${this.#health.lastError ?? "unknown"}`);
    }
    return this.#dayCache.read(day);
  }

  /**
   * The cursor that names main's fold at the lane's position `T`. A batched fold that passed `T` names the cursor before
   * that batch, so its envelopes replay above the baseline. `ahead` until main folds `T`; `evicted` once its marks are gone.
   */
  foldCursor(position: number): FoldCursor {
    const index = this.#foldMarks.findIndex(mark => mark.position >= position);
    const mark = this.#foldMarks[index];
    if (mark === undefined) return { state: "ahead" };
    if (mark.position === position) return { state: "at", cursor: mark.after };
    if (index === 0 && this.#foldMarksEvicted) return { state: "evicted" };
    return { state: "at", cursor: mark.before };
  }

  /** Settles once main's fold has reached `position`; a rebuild that moves past it also settles it. */
  whenFolded(position: number, signal?: AbortSignal): Promise<void> {
    if (this.#authorityPosition >= position) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const onAbort = () => { this.#foldWaiters.delete(waiter); reject(signal?.reason instanceof Error ? signal.reason : new Error("read-aborted")); };
    const waiter = { position, resolve: () => { signal?.removeEventListener("abort", onAbort); resolve(); } };
    if (signal?.aborted === true) { onAbort(); return promise; }
    signal?.addEventListener("abort", onAbort, { once: true });
    this.#foldWaiters.add(waiter);
    return promise;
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
    return readQueueActivity({ from, to, health: this.#health, deps: this.#deps });
  }
}

export function createRunQueueProjection(deps: RunQueueProjectionDeps): RunQueueProjection {
  return new RunQueueProjection(deps);
}
