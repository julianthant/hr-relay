import { createHash } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { buildActivityReport, failureStepOfTaskSpans, type ActivityReportRow } from "../queries/activity-analytics.js";
import { isQueueMember, isQueueTopLevel } from "../../../models/dashboard/queue-parent.js";
import { workerPoolMember, type WorkerSlotRecord } from "../../../models/run/worker-slot.js";
import { canonicalRunChildren, listCanonicalRuns } from "../queries/canonical-runs.js";
import { assertRunStateTimelineCompatible } from "../queries/run-timeline-compatibility.js";
import { runStatePresentation } from "./run-state-presentation.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { z } from "zod";
import { descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import type { Clock } from "../../../rules/time/clock.js";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import {
  DashboardDayWireSchema,
  WorkerCardUnavailableReasonSchema,
  QueueStatusSchema,
  type DashboardDayWire,
  type QueueSurfaceWire,
} from "../../../models/dashboard/projection.js";
import {
  type ActivityLedgerBlock,
  type ActivityReportWire,
  type ActivityAssistantUsage,
} from "../../../models/dashboard/activity.js";
import { DashboardDayPatchSchema, QueueDayCountsSchema } from "../../../models/dashboard/subscription.js";
import { RowRevisionSchema } from "../../../models/dashboard/primitives.js";
import {
  LocalDateSchema,
  ProjectionCursorSchema,
  IsoInstantSchema,
  RunIdSchema,
  WorkflowIdSchema,
  type Fingerprint,
  type BrowserSystemId,
  type IsoInstant,
  type RunId,
} from "../../../rules/identity/ids.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import type { RunSummary } from "../../../models/run/summary.js";
import type { SpanEventWire } from "../../../models/events/types.js";
import { lastRunOf, workerCardOf, type WorkerCardWire } from "./worker-cards.js";
import type { TimelineLine } from "../../storage/events/timeline-reader.js";
import type { DashboardBackgroundReadRequest, DashboardBackgroundReadResult } from "../../storage/sqlite/dashboard-background-read-worker.js";
import type { TimelineRepository } from "../../../models/events/timeline.js";
import { readTimelineRecords, timelineSpanLocation } from "../../storage/events/timeline-reader.js";
import { LogIdentityRefusedError, ProjectionDegradedError } from "../commands/refusals.js";
import { RunTimelineFold, type ProjectedRunLogSnapshot, type RunFoldRecord } from "./run-timeline-fold.js";
import { openQueueRowRead, servedWorkflowId, type QueueRowRead } from "./run-queue-projection/projection-row-reads.js";
import { projectQueueRow } from "./run-queue-projection/projection-rows.js";
import type { CheckQueueDaySources, QueueProjectionReadDeps, ServedSummaryQueries } from "./run-queue-projection/projection-types.js";

export type { ServedSummaryQueries } from "./run-queue-projection/projection-types.js";
export type { ProjectedRunLogEntry, ProjectedRunLogSnapshot, RunFoldRecord } from "./run-timeline-fold.js";

type QueueDaySources = Exclude<Parameters<CheckQueueDaySources>[1], number | undefined>;

interface CachedQueueDay {
  wire: DashboardDayWire;
  sources: QueueDaySources;
  workerKey: string;
  reusable: ReadonlySet<string>;
  builtAt: number;
  validUntil: number;
  cursor: string;
  refreshedRuns: Set<string>;
}

interface QueueDayPatch {
  previous: CachedQueueDay;
  affected: ReadonlySet<string>;
  dayRunIds: readonly string[];
  countDays: readonly string[];
  sameWorkers: boolean;
}

export interface RunQueueProjectionDeps extends QueueProjectionReadDeps {
  readonly assistantUsage?: (from: string, to: string, generatedAt: string) => ActivityAssistantUsage;
  readonly timeline: TimelineRepository;
  readonly stateRoot: string;
  readonly clock: Clock;
  readonly appVersion: string;
  /** One fingerprint over the registered descriptor set — ref workflow-model's skew tripwire. */
  readonly descriptorSetHash: Fingerprint;
  // Activity write-ledger totals come from their separate durable authority, never inferred task spans.
  readonly ledger: {
    foldActivityRange(from: string, to: string): ActivityLedgerBlock;
  };
  readonly scheduleRebuild?: (rebuild: () => void) => void;
  /** Builds the day on the navigation lane; without it the day is built here. */
  readonly dayLane?: DashboardDayLane;
  /** A lane's replica serves days and publishes nothing: an ingest only invalidates its cached days. */
  readonly replica?: true;
}

/* ── the day as a lane serves it ─────────────────────────────────────────── */

/** A served row's identity and status: what main records as published from a day it did not build itself. */
const PublishedSurfaceSchema = z.strictObject({ runId: RunIdSchema, status: QueueStatusSchema, startedAt: IsoInstantSchema });
export type PublishedSurface = z.infer<typeof PublishedSurfaceSchema>;

const QueueRowBasisSchema = z.strictObject({ runId: RunIdSchema, status: QueueStatusSchema,
  rowRevision: RowRevisionSchema, fingerprint: z.string().length(64) });
const QueuePatchBasisSchema = z.strictObject({
  shared: z.string().length(64),
  rows: z.array(QueueRowBasisSchema),
  counts: QueueDayCountsSchema,
});
export type QueuePatchBasis = z.infer<typeof QueuePatchBasisSchema>;

function queueFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function queueRowBasis(row: QueueSurfaceWire): z.infer<typeof QueueRowBasisSchema> {
  return { runId: row.runId, status: row.status, rowRevision: row.rowRevision, fingerprint: queueFingerprint(row) };
}

const LaneDayFactsSchema = z.strictObject({
  /** The timeline position the day's fold reached, in the snapshot its rows were read in. */
  position: z.number().int().nonnegative(),
  surfaces: z.array(PublishedSurfaceSchema),
  /** Whether this read built the day, rather than reusing one it had cached. */
  built: z.boolean(),
  patchBasis: QueuePatchBasisSchema.optional(),
});
export type LaneDayFacts = z.infer<typeof LaneDayFactsSchema>;
/** The day without main's envelope stamp. The lane never names a projection cursor or generation. */
export type UnstampedDayWire = Omit<DashboardDayWire, "projectionGeneration" | "snapshotCursor">;

/** The lane body: `{"d":<unstamped day>,"f":<facts>}`, serialized once where it was built. */
export function laneDayBody(day: DashboardDayWire, facts: Omit<LaneDayFacts, "patchBasis">): { d: UnstampedDayWire; f: LaneDayFacts } {
  const { projectionGeneration: _generation, snapshotCursor: _cursor, ...unstamped } = day;
  const { queueSurfaces, attemptHistory, monthCounts, workflowCounts, statusCounts, ...shared } = unstamped;
  return { d: unstamped, f: { ...facts,
    patchBasis: { counts: { monthCounts, workflowCounts, statusCounts }, rows: queueSurfaces.map(queueRowBasis),
      // Attempt times are validated against each row. Their membership and order are independent facts.
      shared: queueFingerprint([shared, monthCounts, attemptHistory?.map(entry => entry.runId)]) } } };
}

const LANE_DAY_HEAD = "{\"d\":";
const LANE_DAY_FACTS = ",\"f\":";

/** Splits a lane body without parsing the day: the facts are the body's last member, and no key inside them is `f`. */
export function decodeLaneDay(body: string): { dayJson: string; facts: LaneDayFacts } {
  const split = body.lastIndexOf(LANE_DAY_FACTS);
  if (!body.startsWith(LANE_DAY_HEAD) || !body.endsWith("}") || split <= LANE_DAY_HEAD.length) throw new Error("queue-day-lane-body-unverified: frame");
  const facts = LaneDayFactsSchema.parse(JSON.parse(body.slice(split + LANE_DAY_FACTS.length, -1)));
  return { dayJson: body.slice(LANE_DAY_HEAD.length, split), facts };
}

/**
 * Main's stamp, spliced into the lane's day after its two leading members, in the wire's own key order. A body whose
 * leading members are not exactly this day and descriptor set is refused, never re-serialized.
 */
export function stampDashboardDay(dayJson: string, stamp: Readonly<{ day: string; descriptorHash: string; generation: number; cursor: ProjectionCursor }>): string {
  const head = `{"day":${JSON.stringify(stamp.day)},"descriptorHash":${JSON.stringify(stamp.descriptorHash)},`;
  if (!dayJson.startsWith(head) || !dayJson.endsWith("}")) throw new Error("queue-day-lane-body-unverified: head");
  return `${head}"projectionGeneration":${JSON.stringify(stamp.generation)},"snapshotCursor":${JSON.stringify(stamp.cursor)},${dayJson.slice(head.length)}`;
}

/** The navigation lane's day read, as the projection calls it. */
type DashboardDayReadOptions = Readonly<{ slot?: Readonly<{ subscriberId: string; slot: string }>; signal?: AbortSignal; initialSnapshot?: true }>;
export interface DashboardDayLane {
  read(day: string, request: DashboardDayReadOptions): Promise<Readonly<{ body: string; processRevision: number | null }>>;
  /** The current process-facts revision; a reply built at another revision is discarded. */
  processRevision(): number;
}

/** A day read at a dispatch: its body, the generation and cursor main held when it asked, and whether it still holds. */
export interface DashboardDayRead {
  readonly dayJson: string;
  readonly facts: LaneDayFacts;
  readonly generation: number;
  /** The cursor main held when it asked; everything main published at or below it is in the day. */
  readonly dispatchCursor: number;
  /** Built from main's own fold in the dispatching turn, so it is framed at its dispatch cursor with no fold mapping. */
  readonly foldedHere: boolean;
  /** The day as built here, stamped at the dispatch cursor; a lane read carries none. */
  readonly wire: DashboardDayWire | undefined;
  /** False once the projection generation or the process facts moved past the read. */
  current(): boolean;
}

/** Where main's fold stood when the lane's position `T` was reached. */
export type FoldCursor = { readonly state: "at"; readonly cursor: number } | { readonly state: "ahead" | "evicted" };

/** One ingest of main's fold: the timeline position it reached and the cursor before and after its envelopes. */
interface FoldMark { readonly position: number; readonly before: number; after: number }
const FOLD_MARK_LIMIT = 1024;
const DAY_LANE_ATTEMPTS = 3;

type ProjectionCursor = z.infer<typeof ProjectionCursorSchema>;

export type RunQueueProjectionChange =
  | { readonly kind: "patch"; readonly cursor: ProjectionCursor; readonly position: number; readonly day: string; readonly patch: z.infer<typeof DashboardDayPatchSchema> }
  | { readonly kind: "snapshot"; readonly cursor: ProjectionCursor; readonly position: number;
      readonly statusCandidate?: { readonly day: string; readonly replacement: QueueSurfaceWire } }
  | { readonly kind: "generation"; readonly cursor: ProjectionCursor }
  /** Runs whose timeline records an ingest folded, notes included, that no patch or snapshot of that ingest carried. */
  | { readonly kind: "runs"; readonly runIds: readonly RunId[]; readonly position: number };

export interface RunQueueProjectionHealth {
  readonly state: "live" | "degraded";
  readonly lastError?: string;
}

interface CanonicalProjectionSnapshot {
  readonly runs: readonly RunRecord[];
  readonly byId: ReadonlyMap<string, RunRecord>;
  readonly children: ReadonlyMap<string, readonly RunRecord[]>;
}

const DAY_CACHE_LIMIT = 16;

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
  readonly #dayCache = new Map<string, CachedQueueDay>();
  /** Day builds so far, so a lane read can report whether it built its day or reused a cached one. */
  #dayBuilds = 0;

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
    for (const cached of this.#dayCache.values()) if (cached.cursor === previous) cached.cursor = next;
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

  #workerLastRun(claim: ReturnType<AuthorityRepositories["runStateFacts"]["lastClaim"]>,
    readRun: RunQueueProjectionDeps["reader"]["read"], context: QueueRowRead): NonNullable<WorkerCardWire["lastRun"]> {
    const read = claim === undefined ? undefined : readRun(claim.runId);
    const run = read?.state === "present" && read.disposition === "live" ? read.run : undefined;
    return lastRunOf({ claim: claim === undefined ? undefined : { runId: claim.runId, attempt: claim.attempt }, run,
      steps: run === undefined ? [] : context.presentation(run).steps,
      taskIdOf: (nodeId, spanPath) => run === undefined ? undefined : this.#taskIdOf(run, nodeId, spanPath) });
  }

  /** The task contract a span ran, read from the run's own descriptor version only. */
  #taskIdOf(run: RunRecord, nodeId: string, spanPath: string): string | undefined {
    const descriptor = this.#deps.descriptors.resolve(run.envelope.workflow);
    if (descriptor === undefined || descriptor.version !== run.envelope.descriptorVersion) return undefined;
    const node = descriptorRuntimeNodes(descriptor).find(candidate => String(candidate.id) === nodeId);
    if (node?.kind === "task") return String(node.uses.id);
    if (node?.kind !== "transaction") return undefined;
    const completion = node.commit.uses.writeSafety.completion;
    const contract = { probe: node.commit.uses.writeSafety.idempotency.probe, prepare: node.prepare.uses, commit: node.commit.uses,
      verify: completion.kind === "receipt" ? undefined : completion.verify }[spanPath.split("/")[2]?.split("#")[0] ?? ""];
    return contract === undefined ? undefined : "id" in contract ? String(contract.id) : String(contract.taskId);
  }

  #workerTimeline(runId: string, surfaces: readonly QueueSurfaceWire[],
    readRun: RunQueueProjectionDeps["reader"]["read"], context: QueueRowRead): NonNullable<WorkerCardWire["timeline"]> {
    const read = readRun(runId);
    if (read.state !== "present" || read.disposition !== "live") return { state: "unavailable", reason: "run-unavailable" };
    const descriptor = this.#deps.descriptors.resolve(read.run.envelope.workflow);
    if (descriptor !== undefined && (descriptor.version !== read.run.envelope.descriptorVersion
      || descriptor.contractFingerprint !== read.run.envelope.contractFingerprint)) {
      try {
        assertRunStateTimelineCompatible(read.run, descriptor.timeline, this.#deps.authority,
          context.presentation(read.run).steps);
      } catch (error) {
        if (error instanceof LogIdentityRefusedError) return { state: "unavailable", reason: "timeline-incompatible" };
        throw error;
      }
    }
    const surface = surfaces.find(candidate => candidate.runId === runId);
    if (surface === undefined) return { state: "unavailable", reason: "run-not-in-day" };
    return surface.pipeline.length === 0 ? { state: "unavailable", reason: "no-steps-recorded" } : { state: "present" };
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
    else {
      for (const cached of this.#dayCache.values()) {
        for (const id of affected.runIds) cached.refreshedRuns.add(id);
      }
    }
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

  /** Summary seeks and attempt history key on the stored workflow; served rows carry the neutral ID for retired workflows. */
  #storedWorkflowId(context: QueueRowRead, surface: QueueSurfaceWire, patch: QueueDayPatch | undefined) {
    if (surface.workflowUnavailable !== true) return surface.workflowId;
    const stored = context.knownRun(surface.runId)?.envelope.workflow
      ?? patch?.previous.sources.relationships.find(source => source.runId === surface.runId)?.workflowId;
    if (stored === undefined) throw new ProjectionDegradedError("run-summary-source-missing");
    return WorkflowIdSchema.parse(stored);
  }

  #surface(run: RunRecord, children: readonly RunRecord[], read: QueueRowRead): QueueSurfaceWire {
    return projectQueueRow({ run, children, read, deps: this.#deps }).surface;
  }

  buildDashboardDayWire(day: string): DashboardDayWire {
    if (this.#health.state === "degraded") {
      throw new ProjectionDegradedError(`the run/queue projection is degraded and refuses to serve counts: ${this.#health.lastError ?? "unknown"}`);
    }
    const parsedDay = LocalDateSchema.parse(day);
    const summaries = this.#deps.reader.summaries;
    const saved = this.#dayCache.get(parsedDay);
    const cursor = this.cursor();
    const current = saved?.wire.projectionGeneration === this.#generationValue && saved.cursor === cursor ? saved : undefined;
    const atCursor = (wire: DashboardDayWire): DashboardDayWire => wire.snapshotCursor === cursor ? wire : Object.freeze({ ...wire, snapshotCursor: cursor });
    if (this.#deps.replica !== true && current !== undefined && current.refreshedRuns.size === 0) {
      // Classify a changed journal only inside the snapshot that will consume it.
      const revision = this.#deps.authority.checkDaySources?.(parsedDay, current.sources.through);
      const now = this.#deps.clock.nowMs();
      if (revision?.kind === "unchanged" && current.builtAt <= now && now < current.validUntil) {
        current.wire = atCursor(current.wire);
        return current.wire;
      }
    }
    this.#dayCache.delete(parsedDay);
    const read = (): { wire: DashboardDayWire; cache?: CachedQueueDay } => {
      const now = this.#deps.clock.nowMs();
      // Sample the rebuild position in the same snapshot as its rows.
      const previous = current !== undefined && current.builtAt <= now && now < current.validUntil ? current : undefined;
      const revision = summaries === undefined ? undefined : this.#deps.authority.checkDaySources?.(parsedDay, previous?.sources);
      if (previous !== undefined && revision?.kind === "unchanged" && previous.refreshedRuns.size === 0) {
        const wire = atCursor(previous.wire);
        return { wire, cache: { ...previous, wire, sources: { ...previous.sources, through: revision.through } } };
      }
      let patch: QueueDayPatch | undefined;
      if (previous !== undefined && revision?.kind === "runs") {
        const affected = new Set(revision.runIds);
        if ([...previous.refreshedRuns].every(id => affected.has(id))) {
          const sameWorkers = previous.workerKey === this.#workerSurfaceKey(previous.wire.workerAuthority.members);
          patch = { previous, affected, dayRunIds: revision.dayRunIds, countDays: revision.countDays, sameWorkers };
        }
      }
      const { wire, sources, reusable } = this.#buildDashboardDayWire(parsedDay, patch);
      if (revision === undefined || wire.workerAuthority.state === "unavailable" || wire.unavailableWorkerCards !== undefined) return { wire };

      const workerKey = this.#workerSurfaceKey(wire.workerAuthority.members);
      if (typeof workerKey !== "string") return { wire };
      const validUntil = this.#deps.authority.nextDuoLeaseExpiry?.(now) ?? Infinity;
      deepFreeze(wire);
      return { wire, cache: { wire, workerKey,
        sources: { ...sources, through: revision.through, retryConfigFingerprint: revision.kind === "full"
          ? revision.retryConfigFingerprint : previous?.sources.retryConfigFingerprint }, reusable, builtAt: now, validUntil,
        cursor: wire.snapshotCursor, refreshedRuns: new Set() } };
    };
    const { wire, cache } = summaries === undefined ? read() : summaries.withSnapshot(read);
    if (cache !== undefined) {
      const oldest = this.#dayCache.keys().next().value;
      if (this.#dayCache.size >= DAY_CACHE_LIMIT && oldest !== undefined) this.#dayCache.delete(oldest);
      this.#dayCache.set(parsedDay, cache);
    }
    return wire;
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

  /** The day and the facts main needs from it, as the lane serves it; the lane's replica calls this inside its read snapshot. */
  buildLaneDay(day: string): { d: UnstampedDayWire; f: LaneDayFacts } {
    const builds = this.#dayBuilds;
    const wire = this.buildDashboardDayWire(day);
    return laneDayBody(wire, this.#laneFacts(wire, this.#dayBuilds > builds));
  }

  /** A lane replica's days were built with the process facts main sent before; none of them is served again. */
  processFactsChanged(): void {
    this.#dayCache.clear();
  }

  #laneFacts(wire: DashboardDayWire, built: boolean): Omit<LaneDayFacts, "patchBasis"> {
    return { position: this.#authorityPosition, built,
      surfaces: wire.queueSurfaces.map(({ runId, status, startedAt }) => ({ runId, status, startedAt })) };
  }

  /**
   * One read of the day at this dispatch. With a lane it is the lane's reply; without one it is built here, in this turn,
   * so it is current by construction.
   */
  requestDashboardDay(day: string, request: DashboardDayReadOptions = {}): DashboardDayRead | Promise<DashboardDayRead> {
    if (this.#health.state === "degraded") {
      throw new ProjectionDegradedError(`the run/queue projection is degraded and refuses to serve counts: ${this.#health.lastError ?? "unknown"}`);
    }
    const generation = this.#generationValue, dispatchCursor = this.#cursorValue, lane = this.#deps.dayLane;
    if (lane === undefined) {
      const builds = this.#dayBuilds;
      const wire = this.buildDashboardDayWire(day);
      const { dayJson, facts } = decodeLaneDay(JSON.stringify(laneDayBody(wire, this.#laneFacts(wire, this.#dayBuilds > builds))));
      return { dayJson, facts, generation, dispatchCursor, foldedHere: true, wire, current: () => generation === this.#generationValue };
    }
    const revision = lane.processRevision();
    return lane.read(day, request).then(reply => {
      const { dayJson, facts } = decodeLaneDay(reply.body);
      return { dayJson, facts, generation, dispatchCursor, foldedHere: false, wire: undefined,
        current: () => generation === this.#generationValue && reply.processRevision === revision && lane.processRevision() === revision };
    });
  }

  /** The stamp main gives a day read at baseline `cursor`. */
  stampDay(day: string, read: DashboardDayRead, cursor: number): string {
    if (cursor === this.#cursorValue && read.generation === this.#generationValue && read.facts.position === this.#authorityPosition) {
      this.recordPublishedDay(day, read.facts.surfaces);
    }
    return stampDashboardDay(read.dayJson, { day, descriptorHash: this.#deps.descriptorSetHash, generation: read.generation,
      cursor: ProjectionCursorSchema.parse(`pc:${String(cursor)}`) });
  }

  /**
   * `GET /api/v1/dashboard`: the same day read the stream frames, stamped at main's baseline for the lane's position. A read
   * that a generation or process-facts change overtook is asked again, at most three times.
   */
  async servedDashboardDay(day: string, request: Readonly<{ slot?: Readonly<{ subscriberId: string; slot: string }>; signal?: AbortSignal }> = {}): Promise<string> {
    const parsedDay = LocalDateSchema.parse(day);
    for (let attempt = 1; ; attempt++) {
      const read = await this.requestDashboardDay(parsedDay, request);
      if (read.foldedHere) return this.stampDay(parsedDay, read, read.dispatchCursor);
      if (read.current()) await this.whenFolded(read.facts.position, request.signal);
      if (read.current()) {
        const fold = this.foldCursor(read.facts.position);
        if (fold.state === "at") return this.stampDay(parsedDay, read, Math.max(fold.cursor, read.dispatchCursor));
      }
      if (attempt >= DAY_LANE_ATTEMPTS) throw new ProjectionDegradedError("queue-day-lane-read-overtaken");
    }
  }

  #workerSurfaceKey(members: readonly WorkerSlotRecord[]): string | { state: "unavailable" } {
    // SQLite certifies the durable slots, writes and leases. Live views and pending starts are process state.
    try {
      const views = this.#deps.authority.workerMembers?.();
      if (views === undefined) return { state: "unavailable" };
      const pending = [...new Set(members.map(member => member.workflow))]
        .filter(workflow => this.#deps.authority.workerStartupPending?.(workflow) === true);
      return JSON.stringify([views, pending]);
    } catch {
      // A missing observation disables row reuse. The worker card reader reports its own availability.
      return { state: "unavailable" };
    }
  }

  #selectedDaySurfaces(day: string, summaries: ServedSummaryQueries, context: QueueRowRead, patch?: QueueDayPatch): QueueSurfaceWire[] {
    const surfaces: QueueSurfaceWire[] = [];
    const readPage = (afterId: string | undefined, limit: number, workflow?: string) => {
      const page = summaries.queue({ fromDay: day, toDay: day, topLevel: false, limit, workflow,
        ...(afterId === undefined ? {} : { after: { localDay: day, runId: afterId } }) });
      for (const summary of page.items) context.rememberParent(summary.runId, summary.parent);
      for (const summary of page.items) {
        if (summary.localDay !== day) throw new ProjectionDegradedError("queue-summary-day-mismatch");
        const authority = context.readRun(summary.runId);
        const children = summary.children.map(child => context.readRun(child.runId));
        const surface = this.#surface(authority, children, context);
        // A running run whose worker holds a Duo lease reads awaiting-approval; the stored summary cannot see the lease.
        const duoWait = summary.status === "running" && surface.status === "awaiting-approval" && surface.operatorWait.state === "present";
        if (surface.status !== summary.status && !duoWait) throw new ProjectionDegradedError("run-summary-status-stale");
        surfaces.push(surface);
      }
      return page;
    };

    const fullDay = () => {
      let afterId: string | undefined;
      do { afterId = readPage(afterId, 500).next?.runId; } while (afterId !== undefined);
      return surfaces;
    };
    if (patch === undefined || !patch.sameWorkers) return fullDay();

    const selected = patch.dayRunIds.map(runId => ({
      runId, workflowId: context.readRun(runId).envelope.workflow,
    }));
    const reusable = new Map<string, QueueSurfaceWire>();
    for (const surface of patch.previous.wire.queueSurfaces) {
      if (patch.affected.has(surface.runId) || searchPartitionDay(new Date(surface.startedAt)) !== day) continue;
      selected.push({ runId: surface.runId, workflowId: this.#storedWorkflowId(context, surface, patch) });
      if (patch.previous.reusable.has(surface.runId)) reusable.set(surface.runId, surface);
    }
    // The summary merger uses locale order and SQLite seeks in binary order.
    selected.sort((a, b) => a.runId.localeCompare(b.runId));
    if (selected.some((row, index) => index > 0 && selected[index - 1].runId > row.runId)) return fullDay();
    for (const [workflow, rows] of Map.groupBy(selected, row => row.workflowId)) {
      for (let start = 0; start < rows.length;) {
        const cached = reusable.get(rows[start].runId);
        if (cached !== undefined) {
          surfaces.push(cached);
          start += 1;
          continue;
        }
        let end = start + 1;
        while (end < rows.length && end - start < 500 && !reusable.has(rows[end].runId)) end += 1;
        const page = readPage(rows[start - 1]?.runId, end - start, workflow);
        if (page.items.length !== end - start || page.items.some((row, index) => row.runId !== rows[start + index].runId)) {
          throw new ProjectionDegradedError("queue-summary-membership-mismatch");
        }
        start = end;
      }
    }
    return surfaces.sort((a, b) => a.runId.localeCompare(b.runId));
  }

  #buildDashboardDayWire(parsedDay: string, patch?: QueueDayPatch): {
    wire: DashboardDayWire; sources: Omit<QueueDaySources, "through" | "retryConfigFingerprint">; reusable: ReadonlySet<string>;
  } {
    this.#dayBuilds += 1;
    const surfaces: QueueSurfaceWire[] = [];
    let fixtureRuns: readonly RunRecord[] | undefined;
    const monthPrefix = parsedDay.slice(0, 7);
    const monthFrom = `${monthPrefix}-01`;
    const monthEnd = new Date(`${monthFrom}T00:00:00.000Z`);
    monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
    const monthTo = monthEnd.toISOString().slice(0, 10);
    const monthCounts = new Map<string, number>();
    const summaries = this.#deps.reader.summaries;
    let context: QueueRowRead;
    if (summaries !== undefined) {
      context = openQueueRowRead(this.#deps, { cacheReview: true });
      for (const surface of this.#selectedDaySurfaces(parsedDay, summaries, context, patch)) surfaces.push(surface);
      if (patch === undefined) {
        for (const [day, count] of summaries.dayCounts(monthFrom, monthTo)) monthCounts.set(day, count);
      } else {
        for (const { day, count } of patch.previous.wire.monthCounts) monthCounts.set(day, count);
        for (const day of patch.countDays) {
          if (day < monthFrom || day > monthTo) continue;
          const count = day === parsedDay ? surfaces.filter(isQueueTopLevel).length : summaries.dayCounts(day, day).get(day);
          if (count === undefined || count === 0) monthCounts.delete(day);
          else monthCounts.set(day, count);
        }
      }
    } else {
      // Explicit fixture-only compatibility. Production composition always supplies summaries.
      const runs = listCanonicalRuns(this.#deps.reader, "live");
      context = openQueueRowRead(this.#deps, { runs });
      fixtureRuns = runs;
      const children = canonicalRunChildren(runs);
      for (const authority of runs) {
        const rowDay = searchPartitionDay(new Date(authority.envelope.enqueuedAt));
        if (rowDay.startsWith(monthPrefix) && isQueueTopLevel({ parent: context.parentFact(authority) })) {
          monthCounts.set(rowDay, (monthCounts.get(rowDay) ?? 0) + 1);
        }
        if (rowDay !== parsedDay) continue;
        surfaces.push(this.#surface(authority, children.get(authority.envelope.runId) ?? [], context));
      }
    }
    const selectedDayIds = new Set(surfaces.map(surface => surface.runId));
    const related = new Map<string, RunRecord>();
    for (;;) {
      const included = new Set(surfaces.map(surface => surface.runId));
      const missing = [...new Set(surfaces.flatMap(surface => surface.surfaceKind === "operation" ? surface.memberRunIds : []))]
        .filter(runId => !included.has(runId));
      if (missing.length === 0) break;
      this.#deps.reader.withRunTreeSnapshot(missing, runs => {
        const children = canonicalRunChildren(runs);
        for (const run of runs) context.rememberRun(run);
        for (const runId of missing) {
          const run = context.readRun(runId);
          related.set(runId, run);
          surfaces.push(this.#surface(run, children.get(runId) ?? [], context));
        }
      });
    }
    const itemKey = (workflowId: string, itemId: string) => JSON.stringify([workflowId, itemId]);
    const visibleItems = new Map(surfaces.map(surface => [itemKey(this.#storedWorkflowId(context, surface, patch), surface.itemId),
      { workflowId: this.#storedWorkflowId(context, surface, patch), itemId: surface.itemId }]));
    const attempts = visibleItems.size === 0 ? [] : summaries === undefined ? fixtureRuns?.filter(candidate =>
      searchPartitionDay(new Date(candidate.envelope.enqueuedAt)) === parsedDay)
      : summaries.itemAttempts(parsedDay, [...visibleItems.values()]);
    if (attempts === undefined) throw new ProjectionDegradedError("queue-attempt-history-unavailable");
    const surfaceByRunId = new Map(surfaces.map(surface => [surface.runId, surface]));
    const attemptHistory = [...attempts, ...related.values()].map(candidate => {
      const envelope = candidate.envelope;
      const surface = surfaceByRunId.get(envelope.runId);
      const parent = surface?.parent === null || surface?.parent === undefined ? undefined : surfaceByRunId.get(surface.parent.runId);
      const relatedMember = related.has(envelope.runId) && surface !== undefined && isQueueMember(surface)
        && parent?.surfaceKind === "operation" && parent.memberRunIds.includes(envelope.runId);
      if (surface === undefined || (!selectedDayIds.has(envelope.runId) && !relatedMember)
        || (!relatedMember && searchPartitionDay(new Date(envelope.enqueuedAt)) !== parsedDay)
        || surface.workflowId !== servedWorkflowId(this.#deps.descriptors, envelope.workflow) || surface.itemId !== envelope.itemId
        || surface.attempt !== envelope.attempt || Number(surface.rowRevision) !== Number(candidate.version)) {
        throw new ProjectionDegradedError("queue-attempt-history-membership-mismatch");
      }
      return { runId: surface.runId, startedAt: surface.startedAt, endedAt: surface.endedAt };
    });
    const priorityOrder = (priority: "interactive" | "bulk"): number => (priority === "interactive" ? 0 : 1);
    surfaces.sort((a, b) => priorityOrder(a.priority) - priorityOrder(b.priority) || a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId));


    const countable = surfaces.filter(isQueueTopLevel);
    const workflowCounts = new Map<string, number>();
    const statusCounts = new Map<string, number>();

    const workflowStatusCounts = new Map<string, Map<string, number>>();
    for (const surface of countable) {
      workflowCounts.set(surface.workflowId, (workflowCounts.get(surface.workflowId) ?? 0) + 1);
      statusCounts.set(surface.status, (statusCounts.get(surface.status) ?? 0) + 1);
      let byStatus = workflowStatusCounts.get(surface.workflowId);
      if (byStatus === undefined) {
        byStatus = new Map<string, number>();
        workflowStatusCounts.set(surface.workflowId, byStatus);
      }
      byStatus.set(surface.status, (byStatus.get(surface.status) ?? 0) + 1);
    }


    let members: readonly WorkerSlotRecord[] | undefined;
    const sharedRuns = new Set<string>();
    const observedWorkers = new Set<string>();
    const readSharedRun: RunQueueProjectionDeps["reader"]["read"] = runId => {
      sharedRuns.add(runId);
      return this.#deps.reader.read(runId);
    };
    let workerAuthority: DashboardDayWire["workerAuthority"];
    const workerCards: DashboardDayWire["workerCards"] = [];
    const unavailableWorkerCards: NonNullable<DashboardDayWire["unavailableWorkerCards"]> = [];
    try {
      // A retired workflow's standing slots and pools are stored authority this build cannot describe.
      members = this.#deps.authority.listWorkerSlots?.().filter(member => member.retiredAt === null && this.#deps.descriptors.resolve(member.workflow) !== undefined);
      const views = this.#deps.authority.workerMembers?.();
      workerAuthority = members !== undefined && views !== undefined ? { state: "present", members: [...members] }
        : { state: "unavailable", members: [...(members ?? [])], reason: "Worker membership is unavailable." };
      const samples = new Set(this.#deps.authority.listSampleWorkerSlots?.() ?? []);
      for (const member of [...members ?? [], ...samples]) {
        if (views === undefined) continue;
        // A card that cannot be built is served as unavailable; its siblings still render.
        try {
          const view = views.find(candidate => candidate.member.workerId === member.workerId);
          const runId = view?.activity?.runId;
          const showLastRun = runId === undefined && (view === undefined || view.state === "exited"
            || view.state === "running" && (view.activity === undefined || view.activity.state === "idle"));
          const claim = showLastRun ? this.#deps.authority.runStateFacts.lastClaim(member.workerId) : undefined;
          if (showLastRun) observedWorkers.add(member.workerId);
          const lastRun = showLastRun ? this.#workerLastRun(claim, readSharedRun, context) : undefined;
          const timelineRunId = runId ?? (lastRun?.state === "present" ? lastRun.runId : undefined);
          const workerRun = timelineRunId === undefined ? undefined : readSharedRun(timelineRunId);
          const foldRevision = workerRun?.state === "present" ? context.presentation(workerRun.run).revision : 0;
          workerCards.push(workerCardOf({ slot: member, view, foldRevision,
            startupPending: !samples.has(member) && this.#deps.authority.workerStartupPending?.(member.workflow) === true,
            ...(samples.has(member) ? { sample: true } : {}),
            duoSystems: this.#deps.authority.heldDuoLeases?.(member.workerId).map(lease => lease.system),
            writeInFlight: runId => this.#deps.authority.writeInFlight?.(runId) === true,
            ...(lastRun === undefined ? {} : { lastRun }),
            ...(timelineRunId !== undefined ? { timeline: this.#workerTimeline(timelineRunId, surfaces, readSharedRun, context) }
              : lastRun?.state === "unavailable" && lastRun.reason === "run-unavailable" ? { timeline: { state: "unavailable", reason: "run-unavailable" } } : {}),
            resolveRun: runId => {
              const read = readSharedRun(runId);
              return read.state === "present" && read.disposition === "live" ? read.run : undefined;
            } }));
        } catch (error) {
          // A sample card is seeded data; one that cannot be built is a seed bug, never an unavailable member.
          if (samples.has(member)) throw error;
          const reason = WorkerCardUnavailableReasonSchema.safeParse(error instanceof Error ? error.message : undefined);
          unavailableWorkerCards.push({ member: workerPoolMember(member), workerId: member.workerId,
            availability: { state: "unavailable", reason: reason.success ? reason.data : "worker-card-unavailable" } });
        }
      }
    } catch (error) {
      workerAuthority = { state: "unavailable", members: [...(members ?? [])],
        reason: error instanceof Error ? error.message : "Worker authority could not be verified." };
    }

    const wire = DashboardDayWireSchema.parse({
      day: parsedDay,
      descriptorHash: this.#deps.descriptorSetHash,
      projectionGeneration: this.#generationValue,
      snapshotCursor: this.cursor(),
      monthCounts: [...monthCounts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([value, count]) => ({ day: value, count })),
      workflowCounts: [...workflowCounts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([workflowId, count]) => ({
          workflowId,
          count,
          statusCounts: [...(workflowStatusCounts.get(workflowId) ?? new Map<string, number>()).entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([statusKey, statusTotal]) => ({ status: statusKey, count: statusTotal })),
        })),
      statusCounts: [...statusCounts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([statusKey, count]) => ({ status: statusKey, count })),
      queueSurfaces: surfaces,
      attemptHistory,
      workerCards,
      ...(unavailableWorkerCards.length === 0 ? {} : { unavailableWorkerCards }),
      workerAuthority,

      workerPools: this.#deps.authority.listWorkerPools().filter(pool => this.#deps.descriptors.resolve(pool.workflow) !== undefined).map((pool) => ({
        workflowId: pool.workflow,
        desiredWorkers: pool.desiredWorkers,
        version: pool.version,
        plannedBy: pool.plannedBy,
        plannedAt: pool.plannedAt,
      })),
    });
    const relationships = new Map<string, QueueDaySources["relationships"][number]>();
    if (patch !== undefined) {
      for (const source of patch.previous.sources.relationships) {
        if (!patch.affected.has(source.runId)) relationships.set(source.runId, source);
      }
    }
    for (const { envelope } of context.runs()) {
      relationships.set(envelope.runId, { runId: envelope.runId, parentId: envelope.parent?.runId ?? null,
        workflowId: envelope.workflow, itemId: envelope.itemId, day: searchPartitionDay(new Date(envelope.enqueuedAt)) });
    }
    const runIds = new Set([...relationships.keys(), ...sharedRuns]);
    const reusable = new Set<string>();
    for (const surface of surfaces) {
      const run = context.knownRun(surface.runId);
      if (run === undefined) {
        if (patch?.previous.reusable.has(surface.runId)) reusable.add(surface.runId);
      } else {
        // Review and continuation rows can read retained evidence outside their run tree.
        const review = this.#deps.descriptors.resolve(surface.workflowId)?.capabilities?.review === true
          || run.envelope.continuation !== undefined || surface.surfaceKind === "operation" && surface.recordMembers !== undefined;
        if (!review) reusable.add(surface.runId);
      }
      if (surface.surfaceKind !== "operation" || surface.recordMembers === undefined) continue;
      for (const runId of surface.recordMembers.runIds) runIds.add(runId);
      for (const member of surface.recordMembers.members) {
        runIds.add(member.kind === "record" ? member.record.runId : member.ownerRunId);
      }
    }
    return { wire, reusable, sources: { relationships: [...relationships.values()], runIds: [...runIds], workerIds: [...observedWorkers],
      month: { from: monthFrom, to: monthTo, counts: wire.monthCounts } } };
  }


  buildActivityReportWire(from: string, to: string): ActivityReportWire {
    if (this.#deps.reader.summaries !== undefined) return this.#deps.reader.summaries.activity(from, to);
    if (this.#health.state === "degraded") {
      throw new ProjectionDegradedError(
        `the run/queue projection is degraded and refuses to serve activity aggregates: ${this.#health.lastError ?? "unknown"}`,
      );
    }
    const start = z.iso.date().parse(from);
    const end = z.iso.date().parse(to);
    if (start > end) throw new Error(`activity range ${start}..${end} ends before it starts`);

    const activityRows: ActivityReportRow[] = [];
    const people: RunSummary["person"][] = [];
    const runs = listCanonicalRuns(this.#deps.reader, "live");
    const context = openQueueRowRead(this.#deps, { runs });
    const children = canonicalRunChildren(runs);
    for (const authority of runs) {
      const { envelope, lifecycle } = authority;
      const { runId, workflow, enqueuedAt } = envelope;
      const day = searchPartitionDay(new Date(enqueuedAt));
      if (day < start || day > end) continue;

      if (envelope.shape !== "operation" && workflow === "separations") {
        people.push(this.#deps.authority.canonicalPerson?.(runId)
          ?? { state: "unavailable", reason: "canonical-result-reader-unavailable" });
      }
      if (!isQueueTopLevel({ parent: context.parentFact(authority) })) continue;
      const { surface, warningVerdict } = projectQueueRow({ run: authority, children: children.get(runId) ?? [], read: context, deps: this.#deps });
      const durationMs = lifecycle.state === "terminal" && surface.endedAt.state === "present"
        ? Math.max(0, Date.parse(surface.endedAt.value) - Date.parse(surface.startedAt))
        : null;
      const failureStep = surface.status === "failed"
        ? failureStepOfTaskSpans(context.presentation(authority).steps, this.#deps.descriptors.resolve(workflow)?.timeline)
        : undefined;
      let terminal: ActivityReportRow["terminal"];
      if (lifecycle.state === "terminal") {
        terminal = { outcome: lifecycle.outcome };
        if (lifecycle.failureId !== undefined) {
          const failure = this.#deps.authority.getFailure(lifecycle.failureId);
          if (failure === undefined) {
            throw new Error(`run ${runId} settled failed against failure ${lifecycle.failureId}, which authority does not hold; `
              + "refusing to report a failure breakdown with a hole in it");
          }
          terminal.failure = failure;
        }
      }
      const completion = warningVerdict.kind === "present" ? "warnings"
        : warningVerdict.kind === "none" ? "readBack" : "warningsUnknown";
      activityRows.push({ day, enqueuedAt, workflowId: servedWorkflowId(this.#deps.descriptors, workflow), runId, parentRunId: envelope.parent?.runId ?? null,
        status: surface.status, lifecycleState: lifecycle.state, durationMs, completion,
        ...(terminal === undefined ? {} : { terminal }), ...(failureStep === undefined ? {} : { failureStep }) });
    }

    const generatedAt = this.#deps.clock.now().toISOString();
    return buildActivityReport({
      from: start, to: end, generatedAt, rows: activityRows, people, descriptors: this.#deps.descriptors,
      assistantUsage: () => {
        if (this.#deps.assistantUsage === undefined) throw new Error("assistant-usage-source-unavailable");
        return this.#deps.assistantUsage(start, end, generatedAt);
      },
      ledger: () => this.#deps.ledger.foldActivityRange(start, end),
    });
  }
}

export function createRunQueueProjection(deps: RunQueueProjectionDeps): RunQueueProjection {
  return new RunQueueProjection(deps);
}
