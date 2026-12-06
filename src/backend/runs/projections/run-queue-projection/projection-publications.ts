import type { z } from "zod";
import type { QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import { isQueueTopLevel } from "../../../../models/dashboard/queue-parent.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { DashboardDayPatchSchema } from "../../../../models/dashboard/subscription.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { ProjectionDegradedError } from "../../commands/refusals.js";
import { canonicalRunChildren, listCanonicalRuns } from "../../queries/canonical-runs.js";
import type { PublishedSurface } from "./projection-day-reads.js";
import { openQueueRowRead, type QueueRowRead } from "./projection-row-reads.js";
import { projectQueueRow } from "./projection-rows.js";
import type { ProjectionCursor, QueueProjectionReadDeps, RunQueueProjectionChange } from "./projection-types.js";
import type { QueueWorkerAuthority } from "./projection-worker-authority.js";

type DayPatch = { day: string; patch: z.infer<typeof DashboardDayPatchSchema> };

/** One snapshot's runs, the row read over them and the runs a refresh reaches. */
interface PublicationRead {
  readonly byId: ReadonlyMap<string, RunRecord>;
  readonly children: ReadonlyMap<string, readonly RunRecord[]>;
  readonly read: QueueRowRead;
  readonly affected: ReadonlySet<string>;
}

/** What one refresh decided to publish. */
class PublicationPass {
  snapshotNeeded: boolean;
  batchChanged = false;
  crossDay = false;
  filingChanged = false;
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
  for (const runId of runIds) {
    const path = new Set<string>();
    let current = byId.get(runId);
    while (current?.envelope.parent !== undefined) {
      if (path.has(current.envelope.runId)) throw new ProjectionDegradedError("delegation-ancestry-cycle");
      path.add(current.envelope.runId);
      affected.add(current.envelope.parent.runId);
      current = byId.get(current.envelope.parent.runId);
    }
  }
  for (const child of [...affected].flatMap(runId => children.get(runId) ?? [])) {
    affected.add(child.envelope.runId);
    if (child.envelope.parent?.edgeId !== "approved-records") continue;
    for (const filing of children.get(child.envelope.runId) ?? []) {
      if (filing.envelope.parent?.edgeId === "onbase-filing") affected.add(filing.envelope.runId);
    }
  }
  return affected;
}

function hasFiling(surface: QueueSurfaceWire): boolean {
  return surface.parent?.filing !== undefined || (surface.surfaceKind === "operation"
    && surface.recordMembers?.members.some(member => member.kind === "record" && member.filing !== undefined) === true);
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
  }

  /** Worker authority can publish a run's new status before its spans arrive. */
  recordDay(day: string, surfaces: readonly PublishedSurface[]): void {
    for (const { runId, status, startedAt } of surfaces) {
      const previous = this.#rows.get(runId);
      if (previous?.status !== status && searchPartitionDay(new Date(startedAt)) === day) {
        this.#rows.set(runId, { status });
      }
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
      return this.#publish(pass, runs, workerChanged);
    });
  }

  #refresh(pass: PublicationPass, runId: string, scope: PublicationRead): void {
    const run = scope.byId.get(runId);
    if (run === undefined) {
      this.#retire(pass, runId);
      return;
    }
    const previous = this.#rows.get(runId);
    const day = searchPartitionDay(new Date(run.envelope.enqueuedAt));
    const replacement = projectQueueRow({ run, children: scope.children.get(runId) ?? [], read: scope.read, deps: this.#deps }).surface;
    if (this.#batchMoved(replacement)) {
      // A row refresh can beat the poll. Its batch facts must move together
      // for all members, never leak a new revision through one row patch.
      pass.batchChanged = true;
      pass.snapshotNeeded = true;
    }
    const countNeutral = !isQueueTopLevel(replacement) ? previous?.status !== undefined : previous?.status === replacement.status;
    const surface = JSON.stringify(replacement);
    this.#rows.set(runId, { status: replacement.status, surface });
    if (previous?.surface === surface) return;
    if (hasFiling(replacement)) pass.filingChanged = true;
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

  #publish(pass: PublicationPass, runs: readonly RunRecord[], workerChanged: boolean): RunQueueProjectionChange[] {
    const snapshotOnly = pass.batchChanged || pass.crossDay || pass.filingChanged || pass.patches.length > 1;
    if (snapshotOnly) pass.snapshotNeeded = true;
    if (pass.snapshotNeeded) this.#workers.recordSnapshot(runs);
    // Each emitted change takes its own cursor, in emission order.
    const position = this.#ports.position();
    const changes: RunQueueProjectionChange[] = snapshotOnly ? []
      : pass.patches.map(patch => ({ kind: "patch" as const, cursor: this.#ports.takeCursor(), position, ...patch }));
    if (pass.snapshotNeeded) changes.push({ kind: "snapshot", cursor: this.#ports.takeCursor(), position,
      ...(!snapshotOnly && !workerChanged && pass.statusCandidate !== undefined ? { statusCandidate: pass.statusCandidate } : {}) });
    return changes;
  }
}
