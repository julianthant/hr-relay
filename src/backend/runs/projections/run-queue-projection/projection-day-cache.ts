import { withViewFallback } from "../../../storage/sqlite/read-model/model-publication.js";
import type { DashboardDayWire } from "../../../../models/dashboard/projection.js";
import type { WorkerSlotRecord } from "../../../../models/run/worker-slot.js";
import { LocalDateSchema, type Fingerprint } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { buildQueueDay, completeQueueDay } from "./projection-day-builder.js";
import type { CachedQueueDay, QueueDayPatch, QueueProjectionReadDeps, ServedSummaryQueries } from "./projection-types.js";

const DAY_CACHE_LIMIT = 16;
type DayCursor = DashboardDayWire["snapshotCursor"];
type DaySourceRevision = ReturnType<NonNullable<QueueProjectionReadDeps["authority"]["checkDaySources"]>> | undefined;
type DayCacheRead = { wire: DashboardDayWire; cache?: CachedQueueDay };
type DayRead = Readonly<{ day: string; cursor: DayCursor; omitMonthCounts?: true; completeWith?: ServedSummaryQueries }>;

interface QueueDayCacheDeps extends QueueProjectionReadDeps {
  readonly clock: Clock;
  readonly replica?: true;
  readonly descriptorSetHash: Fingerprint;
}

interface QueueDayCacheProjection {
  cursor(): DayCursor;
  generation(): number;
}

function atCursor(wire: DashboardDayWire, cursor: DayCursor): DashboardDayWire {
  return wire.snapshotCursor === cursor ? wire : Object.freeze({ ...wire, snapshotCursor: cursor });
}

function validAt(cached: CachedQueueDay, now: number): boolean {
  return cached.builtAt <= now && now < cached.validUntil;
}

export class QueueDayCache {
  readonly #days = new Map<string, CachedQueueDay>();
  #builds = 0;

  constructor(private readonly deps: QueueDayCacheDeps, private readonly projection: QueueDayCacheProjection) {}

  buildCount(): number {
    return this.#builds;
  }

  invalidate(runIds: readonly string[]): void {
    for (const cached of this.#days.values()) {
      for (const id of runIds) cached.refreshedRuns.add(id);
    }
  }

  clear(): void {
    this.#days.clear();
  }

  restamp(previous: DayCursor, next: DayCursor): void {
    for (const cached of this.#days.values()) if (cached.cursor === previous) cached.cursor = next;
  }

  read(day: string, omitMonthCounts?: true): DashboardDayWire {
    const parsedDay = LocalDateSchema.parse(day);
    const partialKey = `${parsedDay}/selected-day`;
    const cacheKey = omitMonthCounts === true ? partialKey : parsedDay;
    const summaries = this.deps.reader.summaries;
    const cached = this.#days.get(cacheKey);
    const completeWith = omitMonthCounts !== true && cached === undefined ? summaries : undefined;
    const saved = cached ?? (completeWith === undefined ? undefined : this.#days.get(partialKey));
    const cursor = this.projection.cursor();
    const current = saved?.wire.projectionGeneration === this.projection.generation() && saved.cursor === cursor ? saved : undefined;
    const unchanged = completeWith === undefined ? this.#readUnchanged(parsedDay, current, cursor) : undefined;
    if (unchanged !== undefined) return unchanged;

    this.#days.delete(cacheKey);
    const request: DayRead = { day: parsedDay, cursor, omitMonthCounts, completeWith };
    const read = (): DayCacheRead => this.#readSnapshot(request, current, summaries !== undefined);
    const { wire, cache } = summaries === undefined ? read() : summaries.withSnapshot(read);
    if (cache !== undefined) {
      const oldest = this.#days.keys().next().value;
      if (this.#days.size >= DAY_CACHE_LIMIT && oldest !== undefined) this.#days.delete(oldest);
      this.#days.set(cacheKey, cache);
    }
    return wire;
  }

  #readUnchanged(day: string, current: CachedQueueDay | undefined, cursor: DayCursor): DashboardDayWire | undefined {
    if (this.deps.replica === true || current === undefined || current.refreshedRuns.size !== 0) return undefined;
    const revision = this.deps.authority.checkDaySources?.(day, current.sources.through);
    const now = this.deps.clock.nowMs();
    if (revision?.kind !== "unchanged" || !validAt(current, now)) return undefined;
    current.wire = atCursor(current.wire, cursor);
    return current.wire;
  }

  #readSnapshot(request: DayRead, current: CachedQueueDay | undefined, summaryBacked: boolean): DayCacheRead {
    const { day, cursor, omitMonthCounts, completeWith } = request;
    const now = this.deps.clock.nowMs();
    const previous = current !== undefined && validAt(current, now) ? current : undefined;
    const sources = omitMonthCounts === true || completeWith !== undefined ? previous?.sources.through : previous?.sources;
    const revision = summaryBacked ? this.deps.authority.checkDaySources?.(day, sources) : undefined;
    if (previous !== undefined && revision?.kind === "unchanged" && previous.refreshedRuns.size === 0) {
      const before = atCursor(previous.wire, cursor);
      const wire = completeWith === undefined ? before : deepFreeze(completeQueueDay(before, completeWith));
      return { wire, cache: { ...previous, wire, sources: { ...previous.sources, through: revision.through,
        month: { ...previous.sources.month, counts: wire.monthCounts } } } };
    }
    return this.#build(request, previous, revision, now);
  }

  #incrementalPatch(previous: CachedQueueDay | undefined, revision: DaySourceRevision): QueueDayPatch | undefined {
    if (previous === undefined || revision?.kind !== "runs") return undefined;
    const affected = new Set(revision.runIds);
    if (![...previous.refreshedRuns].every(id => affected.has(id))) return undefined;
    const sameWorkers = previous.workerKey === this.#workerSurfaceKey(previous.wire.workerAuthority.members);
    return { previous, affected, dayRunIds: revision.dayRunIds, countDays: revision.countDays, sameWorkers };
  }

  #build({ day, omitMonthCounts }: DayRead, previous: CachedQueueDay | undefined, revision: DaySourceRevision, now: number): DayCacheRead {
    const patch = this.#incrementalPatch(previous, revision);
    this.#builds += 1;
    const { wire, sources, reusable } = buildQueueDay({ day, patch, deps: this.deps, ...(omitMonthCounts === true ? { omitMonthCounts } : {}), stamp: () => ({
      descriptorHash: this.deps.descriptorSetHash,
      projectionGeneration: this.projection.generation(),
      snapshotCursor: this.projection.cursor(),
    }) });
    if (revision === undefined || wire.workerAuthority.state === "unavailable" || wire.unavailableWorkerCards !== undefined) return { wire };

    const workerKey = this.#workerSurfaceKey(wire.workerAuthority.members);
    if (typeof workerKey !== "string") return { wire };
    const validUntil = this.deps.authority.nextDuoLeaseExpiry?.(now) ?? Infinity;
    deepFreeze(wire);
    return { wire, cache: { wire, workerKey,
      sources: { ...sources, through: revision.through, retryConfigFingerprint: revision.kind === "full"
        ? revision.retryConfigFingerprint : previous?.sources.retryConfigFingerprint }, reusable, builtAt: now, validUntil,
      cursor: wire.snapshotCursor, refreshedRuns: new Set() } };
  }

  #workerSurfaceKey(members: readonly WorkerSlotRecord[]): string | { state: "unavailable" } {
    return withViewFallback<string | { state: "unavailable" }>(() => {
      const views = this.deps.authority.workerMembers?.();
      if (views === undefined) return { state: "unavailable" };
      const pending = [...new Set(members.map(member => member.workflow))]
        .filter(workflow => this.deps.authority.workerStartupPending?.(workflow) === true);
      return JSON.stringify([views, pending]);
    }, () => ({ state: "unavailable" }));
  }
}
