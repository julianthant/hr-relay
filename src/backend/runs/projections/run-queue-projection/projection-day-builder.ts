import { DashboardDayWireSchema, type DashboardDayWire, type QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import { isQueueMember, isQueueTopLevel } from "../../../../models/dashboard/queue-parent.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { ProjectionDegradedError } from "../../commands/refusals.js";
import { canonicalRunChildren, listCanonicalRuns } from "../../queries/canonical-runs.js";
import { openQueueRowRead, servedWorkflowId, type QueueRowRead } from "./projection-row-reads.js";
import { projectQueueRow } from "./projection-rows.js";
import { projectQueueWorkerCards } from "./projection-worker-cards.js";
import type { QueueDayPatch, QueueDaySources, QueueProjectionReadDeps, ServedSummaryQueries } from "./projection-types.js";

type DayStamp = Pick<DashboardDayWire, "descriptorHash" | "snapshotCursor"> & { projectionGeneration: number };
type DayBuildInput = Readonly<{
  day: string;
  patch: QueueDayPatch | undefined;
  deps: QueueProjectionReadDeps;
  stamp: () => DayStamp;
  omitMonthCounts?: true;
}>;
type DayBuild = {
  wire: DashboardDayWire;
  sources: Omit<QueueDaySources, "through" | "retryConfigFingerprint">;
  reusable: ReadonlySet<string>;
};
type SelectedRun = { runId: string; workflowId: string };
type SummaryPage = ReturnType<ServedSummaryQueries["queue"]>;
type ReadPage = (afterId: string | undefined, limit: number, workflow?: string) => SummaryPage;

function storedWorkflowId(context: QueueRowRead, surface: QueueSurfaceWire, patch: QueueDayPatch | undefined) {
  if (surface.workflowUnavailable !== true) return surface.workflowId;
  const stored = context.knownRun(surface.runId)?.envelope.workflow
    ?? patch?.previous.sources.relationships.find(source => source.runId === surface.runId)?.workflowId;
  if (stored === undefined) throw new ProjectionDegradedError("run-summary-source-missing");
  return WorkflowIdSchema.parse(stored);
}

function appendSummaryRows(read: QueueRowRead, page: SummaryPage, input: DayBuildInput, surfaces: QueueSurfaceWire[]): void {
  for (const summary of page.items) read.rememberParent(summary.runId, summary.parent);
  for (const summary of page.items) {
    if (summary.localDay !== input.day) throw new ProjectionDegradedError("queue-summary-day-mismatch");
    const run = read.readRun(summary.runId);
    const children = summary.children.map(child => read.readRun(child.runId));
    const { surface, sourceStatus } = projectQueueRow({ run, children, read, deps: input.deps, waitView: "timeline" });
    const duoWait = summary.status === "running" && surface.status === "awaiting-approval" && surface.operatorWait.state === "present";
    if (sourceStatus !== summary.status && !duoWait) throw new ProjectionDegradedError("run-summary-status-stale");
    surfaces.push(surface);
  }
}

function appendFullDay(readPage: ReadPage): void {
  let afterId: string | undefined;
  do { afterId = readPage(afterId, 500).next?.runId; } while (afterId !== undefined);
}

function incrementalRows(read: QueueRowRead, day: string, patch: QueueDayPatch) {
  const selected: SelectedRun[] = patch.dayRunIds.map(runId => ({
    runId, workflowId: read.readRun(runId).envelope.workflow,
  }));
  const reusable = new Map<string, QueueSurfaceWire>();
  for (const surface of patch.previous.wire.queueSurfaces) {
    if (patch.affected.has(surface.runId) || searchPartitionDay(new Date(surface.startedAt)) !== day) continue;
    selected.push({ runId: surface.runId, workflowId: storedWorkflowId(read, surface, patch) });
    if (patch.previous.reusable.has(surface.runId)) reusable.set(surface.runId, surface);
  }
  selected.sort((a, b) => a.runId.localeCompare(b.runId));
  return { selected, reusable };
}

function appendWorkflowRows(
  rows: readonly SelectedRun[], reusable: ReadonlyMap<string, QueueSurfaceWire>, readPage: ReadPage, surfaces: QueueSurfaceWire[],
): void {
  for (let start = 0; start < rows.length;) {
    const cached = reusable.get(rows[start].runId);
    if (cached !== undefined) {
      surfaces.push(cached);
      start += 1;
      continue;
    }
    let end = start + 1;
    while (end < rows.length && end - start < 500 && !reusable.has(rows[end].runId)) end += 1;
    const page = readPage(rows[start - 1]?.runId, end - start);
    if (page.items.length !== end - start || page.items.some((row, index) => row.runId !== rows[start + index].runId)) {
      throw new ProjectionDegradedError("queue-summary-membership-mismatch");
    }
    start = end;
  }
}

function selectedDaySurfaces(input: DayBuildInput, summaries: ServedSummaryQueries, read: QueueRowRead): QueueSurfaceWire[] {
  const { day, patch } = input;
  const surfaces: QueueSurfaceWire[] = [];
  const readPage: ReadPage = (afterId, limit, workflow) => {
    const page = summaries.queue({ fromDay: day, toDay: day, topLevel: false, limit, workflow,
      ...(afterId === undefined ? {} : { after: { localDay: day, runId: afterId } }) });
    appendSummaryRows(read, page, input, surfaces);
    return page;
  };
  if (patch === undefined || !patch.sameWorkers) {
    appendFullDay(readPage);
    return surfaces;
  }
  const { selected, reusable } = incrementalRows(read, day, patch);
  if (selected.some((row, index) => index > 0 && selected[index - 1].runId > row.runId)) {
    appendFullDay(readPage);
    return surfaces;
  }
  for (const [workflow, rows] of Map.groupBy(selected, row => row.workflowId)) {
    appendWorkflowRows(rows, reusable, (after, limit) => readPage(after, limit, workflow), surfaces);
  }
  return surfaces.sort((a, b) => a.runId.localeCompare(b.runId));
}

function monthWindow(day: string) {
  const prefix = day.slice(0, 7);
  const from = `${prefix}-01`;
  const end = new Date(`${from}T00:00:00.000Z`);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return { prefix, from, to: end.toISOString().slice(0, 10) };
}

function summaryMonthCounts(
  input: DayBuildInput, summaries: ServedSummaryQueries, month: ReturnType<typeof monthWindow>, surfaces: readonly QueueSurfaceWire[],
) {
  const { patch } = input;
  const counts = new Map<string, number>();
  if (patch === undefined) {
    for (const [day, count] of summaries.dayCounts(month.from, month.to)) counts.set(day, count);
    return counts;
  }
  for (const { day, count } of patch.previous.wire.monthCounts) counts.set(day, count);
  for (const day of patch.countDays) {
    if (day < month.from || day > month.to) continue;
    const count = day === input.day ? surfaces.filter(isQueueTopLevel).length : summaries.dayCounts(day, day).get(day);
    if (count === undefined || count === 0) counts.delete(day);
    else counts.set(day, count);
  }
  return counts;
}

function projectedDayRows(input: DayBuildInput, monthPrefix: string, summaries?: ServedSummaryQueries) {
  const { day, deps } = input;
  const fixtureRuns = deps.reader.dayRuns?.(day) ?? listCanonicalRuns(deps.reader, "live");
  const read = openQueueRowRead(deps, { runs: fixtureRuns });
  const children = canonicalRunChildren(fixtureRuns);
  const surfaces: QueueSurfaceWire[] = [];
  const monthCounts = summaries !== undefined && input.omitMonthCounts !== true
    ? summaryMonthCounts(input, summaries, monthWindow(day), surfaces) : new Map<string, number>();
  for (const run of fixtureRuns) {
    const rowDay = searchPartitionDay(new Date(run.envelope.enqueuedAt));
    if (summaries === undefined && input.omitMonthCounts !== true && rowDay.startsWith(monthPrefix) && isQueueTopLevel({ parent: read.parentFact(run) })) {
      monthCounts.set(rowDay, (monthCounts.get(rowDay) ?? 0) + 1);
    }
    if (rowDay !== day) continue;
    surfaces.push(projectQueueRow({ run, children: children.get(run.envelope.runId) ?? [], read, deps, waitView: "timeline" }).surface);
  }
  return { read, fixtureRuns, surfaces, monthCounts };
}

function readDayRows(input: DayBuildInput, month: ReturnType<typeof monthWindow>, summaries: ServedSummaryQueries | undefined) {
  const { deps } = input;
  if (summaries === undefined || deps.reader.dayRuns !== undefined) return projectedDayRows(input, month.prefix, summaries);
  const read = openQueueRowRead(deps, { cacheReview: true });
  const surfaces = selectedDaySurfaces(input, summaries, read);
  const monthCounts = input.omitMonthCounts === true ? new Map<string, number>() : summaryMonthCounts(input, summaries, month, surfaces);
  return { read, fixtureRuns: undefined, surfaces, monthCounts };
}

function appendRelatedMembers(deps: QueueProjectionReadDeps, read: QueueRowRead, surfaces: QueueSurfaceWire[]) {
  const related = new Map<string, RunRecord>();
  for (;;) {
    const included = new Set(surfaces.map(surface => surface.runId));
    const missing = [...new Set(surfaces.flatMap(surface => surface.surfaceKind === "operation" ? surface.memberRunIds : []))]
      .filter(runId => !included.has(runId));
    if (missing.length === 0) return related;
    deps.reader.withRunTreeSnapshot(missing, runs => {
      const children = canonicalRunChildren(runs);
      for (const run of runs) read.rememberRun(run);
      for (const runId of missing) {
        const run = read.readRun(runId);
        related.set(runId, run);
        surfaces.push(projectQueueRow({ run, children: children.get(runId) ?? [], read, deps, waitView: "timeline" }).surface);
      }
    });
  }
}

function admittedAttempt(
  input: DayBuildInput, candidate: RunRecord, surface: QueueSurfaceWire | undefined,
  membership: Readonly<{ selectedDayIds: ReadonlySet<string>; relatedMember: boolean }>,
) {
  const { envelope } = candidate;
  const { selectedDayIds, relatedMember } = membership;
  if (surface === undefined || (!selectedDayIds.has(envelope.runId) && !relatedMember)
    || (!relatedMember && searchPartitionDay(new Date(envelope.enqueuedAt)) !== input.day)
    || surface.workflowId !== servedWorkflowId(input.deps.descriptors, envelope.workflow) || surface.itemId !== envelope.itemId
    || surface.attempt !== envelope.attempt || Number(surface.rowRevision) !== Number(candidate.version)) {
    throw new ProjectionDegradedError("queue-attempt-history-membership-mismatch");
  }
  return { runId: surface.runId, startedAt: surface.startedAt, endedAt: surface.endedAt };
}

function readAttemptHistory(input: DayBuildInput, dayRows: ReturnType<typeof readDayRows>, summaries: ServedSummaryQueries | undefined) {
  const { surfaces, read, fixtureRuns } = dayRows;
  const { day, patch, deps } = input;
  const selectedDayIds = new Set(surfaces.map(surface => surface.runId));
  const related = appendRelatedMembers(deps, read, surfaces);
  const itemKey = (workflowId: string, itemId: string) => JSON.stringify([workflowId, itemId]);
  const visibleItems = new Map(surfaces.map(surface => [itemKey(storedWorkflowId(read, surface, patch), surface.itemId),
    { workflowId: storedWorkflowId(read, surface, patch), itemId: surface.itemId }]));
  const attempts = visibleItems.size === 0 ? [] : summaries === undefined || fixtureRuns !== undefined ? fixtureRuns?.filter(candidate =>
    searchPartitionDay(new Date(candidate.envelope.enqueuedAt)) === day)
    : summaries.itemAttempts(day, [...visibleItems.values()]);
  if (attempts === undefined) throw new ProjectionDegradedError("queue-attempt-history-unavailable");
  const surfaceByRunId = new Map(surfaces.map(surface => [surface.runId, surface]));
  return [...attempts, ...related.values()].map(candidate => {
    const runId = candidate.envelope.runId;
    const surface = surfaceByRunId.get(runId);
    const parent = surface?.parent == null ? undefined : surfaceByRunId.get(surface.parent.runId);
    const relatedMember = related.has(runId) && surface !== undefined && isQueueMember(surface)
      && parent?.surfaceKind === "operation" && parent.memberRunIds.includes(runId);
    return admittedAttempt(input, candidate, surface, { selectedDayIds, relatedMember });
  });
}

function queueCounts(surfaces: readonly QueueSurfaceWire[], failedStarts: DashboardDayWire["failedStarts"]) {
  const countable = [...surfaces.filter(isQueueTopLevel), ...(failedStarts ?? [])];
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
  return { workflowCounts, statusCounts, workflowStatusCounts, failedStarts };
}

function sortedCounts(counts: ReadonlyMap<string, number>) {
  return [...counts].sort(([a], [b]) => a.localeCompare(b));
}

function monthCountRows(counts: ReadonlyMap<string, number>): { day: string; count: number }[] {
  return sortedCounts(counts).map(([day, count]) => ({ day, count }));
}

export function completeQueueDay(wire: DashboardDayWire, summaries: ServedSummaryQueries): DashboardDayWire {
  const { from, to } = monthWindow(wire.day);
  return DashboardDayWireSchema.parse({ ...wire, monthCounts: monthCountRows(summaries.dayCounts(from, to)) });
}

function dayWire(input: DayBuildInput, parts: Readonly<{
  rows: ReturnType<typeof readDayRows>;
  attemptHistory: ReturnType<typeof readAttemptHistory>;
  workers: ReturnType<typeof projectQueueWorkerCards>;
  counts: ReturnType<typeof queueCounts>;
}>): DashboardDayWire {
  const { deps } = input;
  const { surfaces, monthCounts } = parts.rows;
  const { workflowCounts, statusCounts, workflowStatusCounts } = parts.counts;
  const { workerAuthority, workerCards, unavailableWorkerCards } = parts.workers;
  return DashboardDayWireSchema.parse({
    day: input.day,
    ...input.stamp(),
    monthCounts: monthCountRows(monthCounts),
    workflowCounts: sortedCounts(workflowCounts).map(([workflowId, count]) => ({
      workflowId,
      count,
      statusCounts: sortedCounts(workflowStatusCounts.get(workflowId) ?? new Map<string, number>())
        .map(([status, count]) => ({ status, count })),
    })),
    statusCounts: sortedCounts(statusCounts).map(([status, count]) => ({ status, count })),
    queueSurfaces: surfaces,
    ...(parts.counts.failedStarts?.length ? { failedStarts: parts.counts.failedStarts } : {}),
    attemptHistory: parts.attemptHistory,
    workerCards,
    ...(unavailableWorkerCards.length === 0 ? {} : { unavailableWorkerCards }),
    workerAuthority,
    workerPools: deps.authority.listWorkerPools().filter(pool => deps.descriptors.resolve(pool.workflow) !== undefined).map(pool => ({
      workflowId: pool.workflow,
      desiredWorkers: pool.desiredWorkers,
      version: pool.version,
      plannedBy: pool.plannedBy,
      plannedAt: pool.plannedAt,
    })),
  });
}

function relationshipSources(read: QueueRowRead, patch: QueueDayPatch | undefined) {
  const relationships = new Map<string, QueueDaySources["relationships"][number]>();
  if (patch !== undefined) {
    for (const source of patch.previous.sources.relationships) {
      if (!patch.affected.has(source.runId)) relationships.set(source.runId, source);
    }
  }
  for (const { envelope } of read.runs()) {
    relationships.set(envelope.runId, { runId: envelope.runId, parentId: envelope.parent?.runId ?? null,
      workflowId: envelope.workflow, itemId: envelope.itemId, day: searchPartitionDay(new Date(envelope.enqueuedAt)) });
  }
  return relationships;
}

function isReusable(input: DayBuildInput, read: QueueRowRead, surface: QueueSurfaceWire): boolean {
  const run = read.knownRun(surface.runId);
  if (run === undefined) return input.patch?.previous.reusable.has(surface.runId) === true;
  return !(input.deps.descriptors.resolve(surface.workflowId)?.capabilities?.review === true
    || run.envelope.continuation !== undefined || surface.surfaceKind === "operation" && surface.recordMembers !== undefined);
}

function rowSources(input: DayBuildInput, rows: ReturnType<typeof readDayRows>, sharedRuns: ReadonlySet<string>) {
  const relationships = relationshipSources(rows.read, input.patch);
  const runIds = new Set([...relationships.keys(), ...sharedRuns]);
  const reusable = new Set<string>();
  for (const surface of rows.surfaces) {
    const earlier = rows.read.earlierSaveRuns.get(surface.runId);
    if (earlier !== undefined) runIds.add(earlier);
    else if (isReusable(input, rows.read, surface)) reusable.add(surface.runId);
    if (surface.surfaceKind !== "operation" || surface.recordMembers === undefined) continue;
    for (const runId of surface.recordMembers.runIds) runIds.add(runId);
    for (const member of surface.recordMembers.members) {
      runIds.add(member.kind === "record" ? member.record.runId : member.ownerRunId);
    }
  }
  return { relationships: [...relationships.values()], runIds: [...runIds], reusable };
}

function priorityOrder(priority: "interactive" | "bulk"): number {
  return priority === "interactive" ? 0 : 1;
}

export function buildQueueDay(input: DayBuildInput): DayBuild {
  const { deps } = input;
  const month = monthWindow(input.day);
  const summaries = deps.reader.summaries;
  const rows = readDayRows(input, month, summaries);
  const attemptHistory = readAttemptHistory(input, rows, summaries);
  rows.surfaces.sort((a, b) => priorityOrder(a.priority) - priorityOrder(b.priority) || a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId));
  const counts = queueCounts(rows.surfaces, deps.authority.failedStarts?.(input.day));
  const workers = projectQueueWorkerCards({ authority: deps.authority, descriptors: deps.descriptors, context: rows.read,
    surfaces: rows.surfaces, readRun: id => deps.reader.read(id) });
  const wire = dayWire(input, { rows, attemptHistory, workers, counts });
  const { relationships, runIds, reusable } = rowSources(input, rows, workers.sharedRuns);
  return { wire, reusable, sources: { relationships, runIds, workerIds: [...workers.observedWorkers],
    month: { from: month.from, to: month.to, counts: wire.monthCounts } } };
}
