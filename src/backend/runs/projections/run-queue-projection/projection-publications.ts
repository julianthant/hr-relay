import type { z } from "zod";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import { isQueueTopLevel } from "../../../../models/dashboard/queue-parent.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { DashboardDayPatchSchema } from "../../../../models/dashboard/subscription.js";
import type { QueueParent } from "../../../../models/dashboard/queue-parent.js";
import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import { ProjectionDegradedError } from "../../commands/refusals.js";
import { canonicalRunChildren, listCanonicalRuns } from "../../queries/canonical-runs.js";
import type { PublishedSurface } from "./projection-day-reads.js";
import { openQueueRowRead, type QueueRowRead } from "./projection-row-reads.js";
import { projectQueueRow } from "./projection-rows.js";
import type { ProjectionCursor, QueueProjectionReadDeps, RunQueueProjectionChange } from "./projection-types.js";
import { liveRunDigest, liveRunFactsOf, type LiveRunFacts, type QueueWorkerAuthority } from "./projection-worker-authority.js";

type DayPatch = { day: string; patch: z.infer<typeof DashboardDayPatchSchema> };

/** One snapshot's runs, the row read over them and the runs a refresh reaches. */
interface PublicationRead {
  readonly byId: ReadonlyMap<string, RunRecord>;
  readonly children: ReadonlyMap<string, readonly RunRecord[]>;
  readonly read: QueueRowRead;
  readonly affected: ReadonlySet<string>;
  readonly fold?: true;
}

type RunReader = QueueProjectionReadDeps["reader"];

function addAncestors(ids: Set<string>, runId: string, runs: ReadonlyMap<string, RunRecord>): void {
  const path = new Set<string>();
  let current = runs.get(runId);
  while (current?.envelope.parent !== undefined) {
    if (path.has(current.envelope.runId)) throw new ProjectionDegradedError("delegation-ancestry-cycle");
    path.add(current.envelope.runId);
    const parentId = current.envelope.parent.runId;
    ids.add(parentId);
    current = runs.get(parentId);
  }
}

/** A run row without the fields a heartbeat rewrites. */
function heartbeatFreeRow(run: RunRecord | undefined): string | undefined {
  return run === undefined ? undefined : JSON.stringify({ ...run, version: 0, updatedAt: "", lifecycle: { ...run.lifecycle, heartbeatAt: undefined } });
}

function queueRunOrder(left: RunRecord, right: RunRecord): number {
  return Number(left.envelope.priority === "bulk") - Number(right.envelope.priority === "bulk")
    || Date.parse(left.envelope.enqueuedAt) - Date.parse(right.envelope.enqueuedAt)
    || left.envelope.runId.localeCompare(right.envelope.runId);
}

/** Canonical membership at the last admitted Queue journal position. */
class PublicationRunIndex {
  readonly runs = new Map<string, RunRecord>();
  readonly #children = new Map<string, Map<string, RunRecord>>();
  readonly #digests = new Map<string, bigint>();
  readonly #claimed = new Set<string>();
  #sum = 0n;
  // A child's parent link and visibility are fixed at creation, so authenticated facts stay valid while it keeps its parent.
  readonly #parents = new Map<string, QueueParent>();

  constructor(runs: readonly RunRecord[]) {
    for (const run of runs) this.#replace(run.envelope.runId, run);
  }

  /** Refreshed runs and ancestors, substantive changes, and revisions that moved only on a heartbeat. */
  refresh(runIds: readonly string[], reader: RunReader): { affected: Set<string>; moved: boolean; heartbeats: string[] } {
    const affected = new Set(runIds);
    const heartbeats: string[] = [];
    let moved = false;
    // A removed row no longer tells us which ancestor used to include it.
    for (const id of runIds) addAncestors(affected, id, this.runs);
    for (const id of affected) {
      const current = reader.read(id);
      const run = current.state === "present" && current.disposition === "live" ? current.run : undefined;
      const former = this.runs.get(id);
      if (heartbeatFreeRow(former) !== heartbeatFreeRow(run)) moved = true;
      else if (run !== undefined && former !== undefined && former.version !== run.version) {
        // Only a held claim heartbeats; an unclaimed revision such as an OCR review edit is substantive.
        if (runClaim(former) !== undefined && runClaim(run) !== undefined) heartbeats.push(id);
        else moved = true;
      }
      this.#replace(id, run);
      addAncestors(affected, id, this.runs);
    }
    return { affected, moved, heartbeats };
  }

  facts(): LiveRunFacts {
    return { sum: this.#sum, claimedIds: [...this.#claimed].sort() };
  }

  someRunOrChild(runIds: Iterable<string>, predicate: ((run: RunRecord) => boolean) | undefined): boolean {
    if (predicate === undefined) return false;
    for (const id of runIds) {
      const run = this.runs.get(id);
      if (run !== undefined && predicate(run)) return true;
      for (const child of this.#children.get(id)?.values() ?? []) {
        if (predicate(child)) return true;
      }
    }
    return false;
  }

  /** Parent facts for these runs; only a run the index has not authenticated yet reaches the authority's family read. */
  parentsOf(runs: readonly RunRecord[], authority: QueueProjectionReadDeps["authority"]): Map<string, QueueParent | null> {
    const missing = runs.flatMap(run => run.envelope.parent === undefined || this.#parents.has(run.envelope.runId) ? [] : [run.envelope]);
    if (missing.length > 0) {
      for (const [id, parent] of authority.queueParents(missing)) if (parent !== null && this.runs.has(id)) this.#parents.set(id, parent);
    }
    const result = new Map<string, QueueParent | null>();
    for (const run of runs) {
      const id = run.envelope.runId, parent = run.envelope.parent === undefined ? null : this.#parents.get(id);
      if (parent === undefined) throw new ProjectionDegradedError("queue-parent-source-unavailable");
      result.set(id, parent);
    }
    return result;
  }

  childrenOf(id: string): readonly RunRecord[] {
    return [...(this.#children.get(id)?.values() ?? [])].sort(queueRunOrder);
  }

  /** Replaces this run's fingerprint term, claim and authenticated parent fact. */
  #account(id: string, run: RunRecord | undefined): void {
    const former = this.runs.get(id)?.envelope.parent, next = run?.envelope.parent;
    if (run === undefined || former?.runId !== next?.runId || former?.edgeId !== next?.edgeId) this.#parents.delete(id);
    this.#sum -= this.#digests.get(id) ?? 0n;
    this.#digests.delete(id);
    this.#claimed.delete(id);
    if (run === undefined) return;
    const digest = liveRunDigest(run);
    this.#digests.set(id, digest);
    this.#sum += digest;
    if (runClaim(run) !== undefined) this.#claimed.add(id);
  }

  #replace(id: string, run: RunRecord | undefined): void {
    const former = this.runs.get(id)?.envelope.parent;
    if (former !== undefined) {
      const siblings = this.#children.get(former.runId);
      siblings?.delete(id);
      if (siblings?.size === 0) this.#children.delete(former.runId);
    }
    this.#account(id, run);
    if (run === undefined) { this.runs.delete(id); return; }
    this.runs.set(id, run);
    const parent = run.envelope.parent?.runId;
    if (parent === undefined) return;
    const siblings = this.#children.get(parent) ?? new Map<string, RunRecord>();
    siblings.set(id, run);
    this.#children.set(parent, siblings);
  }
}

/** What one refresh decided to publish. */
class PublicationPass {
  snapshotNeeded: boolean;
  batchChanged = false;
  dependentRowsChanged = false;
  crossDay = false;
  // A claim's revision belongs to its own row and actions.
  heartbeat = false;
  statusCandidate?: { day: string; replacement: QueueSurfaceWire };
  readonly patches: DayPatch[] = [];

  constructor(workerChanged: boolean) {
    this.snapshotNeeded = workerChanged;
  }
}

/** The refreshed runs with their ancestors and their direct children. */
function affectedRuns(runIds: readonly string[], byId: ReadonlyMap<string, RunRecord>,
  children: ReadonlyMap<string, readonly RunRecord[]>): Set<string> {
  const affected = new Set(runIds);
  for (const id of runIds) addAncestors(affected, id, byId);
  for (const runId of [...affected]) for (const child of children.get(runId) ?? []) affected.add(child.envelope.runId);
  return affected;
}

function scopedPublicationRead(deps: QueueProjectionReadDeps, index: PublicationRunIndex, affected: ReadonlySet<string>): PublicationRead {
  const children = new Map<string, readonly RunRecord[]>();
  const nearby = new Map<string, RunRecord>();
  for (const id of affected) {
    const run = index.runs.get(id);
    if (run === undefined) continue;
    nearby.set(id, run);
    const direct = index.childrenOf(id);
    children.set(id, direct);
    for (const child of direct) nearby.set(child.envelope.runId, child);
  }
  const runs = [...nearby.values()];
  const read = openQueueRowRead(deps, { runs, parents: index.parentsOf(runs, deps.authority), cacheReview: true });
  return { byId: index.runs, children, read, affected, fold: true };
}

/** The served row at the run's new revision, or undefined when the row carries a revision a restamp cannot move. */
function restampedRow(held: string, run: RunRecord): object | undefined {
  const row = QueueSurfaceWireSchema.parse(JSON.parse(held));
  // A parked-write check names the run version it was projected at.
  if (row.actions.some(action => action.kind === "command" && action.checkTarget !== undefined)) return undefined;
  const expectedVersion = run.version;
  return { ...row, rowRevision: expectedVersion, updatedAt: run.updatedAt,
    ...(row.pauseControl === undefined ? {} : { pauseControl: { ...row.pauseControl, expectedVersion } }),
    actions: row.actions.map(action => action.kind === "command" ? { ...action, expectedVersion }
      : action.navigate.kind === "rerun" ? { ...action, navigate: { ...action.navigate, expectedVersion } } : action) };
}

/** A holder's change can move its unrefreshed children's links and actions; the day read serves them together. */
function markDependentRows(pass: PublicationPass, children: readonly RunRecord[], affected: ReadonlySet<string>): void {
  if (children.some(child => !affected.has(child.envelope.runId))) pass.dependentRowsChanged = true;
}

/** Whether a holder above the run, up to its linked parent, sits on another day. */
function crossesDay(run: RunRecord, day: string, { byId, read }: PublicationRead): boolean {
  let crosses = false;
  let holder = run;
  while (holder.envelope.parent !== undefined) {
    if (read.parentFact(holder)?.visibility === "linked") break;
    const parent = byId.get(holder.envelope.parent.runId);
    if (parent === undefined) throw new ProjectionDegradedError("queue-parent-source-unavailable");
    if (searchPartitionDay(new Date(parent.envelope.enqueuedAt)) !== day) crosses = true;
    holder = parent;
  }
  return crosses;
}

interface QueuePublicationPorts {
  takeCursor(): ProjectionCursor;
  position(): number;
}

/** The rows the Queue last published and the patches or snapshot a refresh publishes next. */
export class QueuePublications {
  readonly #rows = new Map<string, { status: QueueSurfaceWire["status"]; surface?: string }>();
  #index?: PublicationRunIndex;
  #evidence?: number;
  readonly #deps: QueueProjectionReadDeps;
  readonly #workers: QueueWorkerAuthority;
  readonly #ports: QueuePublicationPorts;

  constructor(deps: QueueProjectionReadDeps, workers: QueueWorkerAuthority, ports: QueuePublicationPorts) {
    this.#deps = deps;
    this.#workers = workers;
    this.#ports = ports;
  }

  clear(): void {
    this.#rows.clear();
    this.#evidence = undefined;
  }

  rebaseline(): LiveRunFacts {
    this.#index = new PublicationRunIndex(listCanonicalRuns(this.#deps.reader, "live"));
    return this.#index.facts();
  }

  currentFacts(): LiveRunFacts | undefined {
    if (this.#index !== undefined && this.#deps.authority.runStateFacts.changes().position === this.#ports.position()) {
      return this.#index.facts();
    }
    return undefined;
  }

  /** The rows a day read served, as the subscriber now holds them; worker authority can publish a status before its spans arrive. */
  recordDay(day: string, surfaces: readonly PublishedSurface[]): void {
    for (const { runId, status, startedAt, row } of surfaces) {
      if (searchPartitionDay(new Date(startedAt)) !== day) continue;
      if (row !== undefined) this.#rows.set(runId, { status, surface: row });
      else if (this.#rows.get(runId)?.status !== status) this.#rows.set(runId, { status });
    }
  }

  /** The day changes a refresh publishes, each with its own cursor in emission order. A snapshot carries every run. */
  changes(runIds: readonly string[], workerChanged: boolean): RunQueueProjectionChange[] {
    return this.#deps.reader.withRunTreeSnapshot([], () => {
      const runs = listCanonicalRuns(this.#deps.reader, "live");
      const byId = new Map(runs.map((run) => [run.envelope.runId, run]));
      const children = canonicalRunChildren(runs);
      const read = openQueueRowRead(this.#deps, { runs });
      const scope: PublicationRead = { byId, children, read, affected: affectedRuns(runIds, byId, children) };
      const pass = new PublicationPass(workerChanged);
      for (const runId of scope.affected) this.#refresh(pass, runId, scope);
      return this.#publish(pass, () => liveRunFactsOf(runs), workerChanged);
    });
  }

  foldChanges(runIds: readonly string[]): RunQueueProjectionChange[] {
    const index = this.#index ??= new PublicationRunIndex(listCanonicalRuns(this.#deps.reader, "live"));
    const { requiresDaySnapshot } = this.#deps.authority;
    const hadDaySnapshot = index.someRunOrChild(runIds, requiresDaySnapshot);
    const { affected, moved, heartbeats } = index.refresh(runIds, this.#deps.reader);
    const pass = new PublicationPass(false);
    if (hadDaySnapshot || index.someRunOrChild(affected, requiresDaySnapshot)) {
      // Read whenever this branch runs, so an unchanged revision covers every commit since its last fold.
      const evidence = this.#deps.authority.runEvidenceRevision?.();
      const served = moved || evidence === undefined || evidence !== this.#evidence;
      this.#evidence = evidence;
      // The day read authenticates the record group and publishes its linked rows at one cursor.
      if (served) {
        for (const id of affected) this.#rows.delete(id);
        pass.snapshotNeeded = true;
      } else this.#restampHeartbeats(pass, index, heartbeats);
    } else {
      const scope = scopedPublicationRead(this.#deps, index, affected);
      for (const id of affected) this.#refresh(pass, id, scope);
    }
    return this.#publish(pass, () => index.facts(), false);
  }

  /** A heartbeat moves only revisions, so the served row is restamped without reading the run's family; an unserved row takes the day read. */
  #restampHeartbeats(pass: PublicationPass, index: PublicationRunIndex, heartbeats: readonly string[]): void {
    pass.heartbeat = true;
    for (const id of heartbeats) {
      const run = index.runs.get(id), held = this.#rows.get(id);
      const replacement = run === undefined || held?.surface === undefined ? undefined : restampedRow(held.surface, run);
      if (run === undefined || held === undefined || replacement === undefined) {
        this.#rows.delete(id);
        pass.snapshotNeeded = true;
        continue;
      }
      const patch = DashboardDayPatchSchema.parse({ operation: "replace-queue-surface", target: { runId: id, rowRevision: run.version }, replacement });
      this.#rows.set(id, { status: held.status, surface: JSON.stringify(replacement) });
      pass.patches.push({ day: searchPartitionDay(new Date(run.envelope.enqueuedAt)), patch });
    }
  }

  #refresh(pass: PublicationPass, runId: string, scope: PublicationRead): void {
    const run = scope.byId.get(runId);
    if (run === undefined) {
      this.#retire(pass, runId);
      return;
    }
    const previous = this.#rows.get(runId);
    const day = searchPartitionDay(new Date(run.envelope.enqueuedAt));
    const children = scope.children.get(runId) ?? [];
    const replacement = projectQueueRow({ run, children, read: scope.read, deps: this.#deps, ...(scope.fold === true ? { fold: true as const } : {}) }).surface;
    if (this.#batchMoved(replacement)) {
      // A row refresh can beat the poll. Its batch facts must move together
      // for all members, never leak a new revision through one row patch.
      pass.batchChanged = true;
      pass.snapshotNeeded = true;
    }
    const countNeutral = previous === undefined ? pass.heartbeat : !isQueueTopLevel(replacement) || previous.status === replacement.status;
    const surface = JSON.stringify(replacement);
    this.#rows.set(runId, { status: replacement.status, surface });
    if (previous?.surface === surface) return;
    if (!pass.heartbeat) markDependentRows(pass, children, scope.affected);
    if (crossesDay(run, day, scope)) pass.crossDay = true;
    if (pass.crossDay) pass.snapshotNeeded = true;
    if (!countNeutral) {
      pass.snapshotNeeded = true;
      if (isQueueTopLevel(replacement) && scope.affected.size === 1) pass.statusCandidate = { day, replacement };
      return;
    }
    pass.patches.push({ day, patch: DashboardDayPatchSchema.parse({
      operation: "replace-queue-surface",
      target: { runId, rowRevision: replacement.rowRevision },
      replacement,
    }) });
  }

  #batchMoved({ session: batch }: QueueSurfaceWire): boolean {
    return batch.state === "present" && batch.presentation !== undefined
      && this.#workers.batchChanged(batch.sessionId, batch.presentation.version);
  }

  #retire(pass: PublicationPass, runId: string): void {
    if (this.#rows.get(runId)?.status === undefined) return;
    this.#rows.delete(runId);
    pass.snapshotNeeded = true;
  }

  #publish(pass: PublicationPass, runs: () => LiveRunFacts, workerChanged: boolean): RunQueueProjectionChange[] {
    const snapshotOnly = pass.batchChanged || pass.dependentRowsChanged || pass.crossDay || (pass.patches.length > 1 && !pass.heartbeat);
    if (snapshotOnly) pass.snapshotNeeded = true;
    if (pass.snapshotNeeded) this.#workers.recordSnapshot(runs());
    // Each emitted change takes its own cursor, in emission order.
    const position = this.#ports.position();
    const changes: RunQueueProjectionChange[] = snapshotOnly ? []
      : pass.patches.map(patch => ({ kind: "patch" as const, cursor: this.#ports.takeCursor(), position, ...patch }));
    if (pass.snapshotNeeded) changes.push({ kind: "snapshot", cursor: this.#ports.takeCursor(), position,
      ...(!snapshotOnly && !workerChanged && pass.statusCandidate !== undefined ? { statusCandidate: pass.statusCandidate } : {}) });
    return changes;
  }
}
