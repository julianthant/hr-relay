import { createHash } from "node:crypto";
import { z } from "zod";
import { QueueStatusSchema, type DashboardDayWire, type QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import { RowRevisionSchema } from "../../../../models/dashboard/primitives.js";
import { QueueDayCountsSchema } from "../../../../models/dashboard/subscription.js";
import { IsoInstantSchema, LocalDateSchema, ProjectionCursorSchema, RunIdSchema, type Fingerprint } from "../../../../rules/identity/ids.js";
import { ProjectionDegradedError } from "../../commands/refusals.js";
import type { FoldCursor, RunQueueProjectionHealth } from "./projection-types.js";

/** A served row's identity, status and JSON: what main records as published from a day it did not build itself. */
const PublishedSurfaceSchema = z.strictObject({ runId: RunIdSchema, status: QueueStatusSchema, startedAt: IsoInstantSchema, row: z.string().min(2).optional() });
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
type LaneDayFacts = z.infer<typeof LaneDayFactsSchema>;
/** The day without main's envelope stamp. The lane never names a projection cursor or generation. */
type UnstampedDayWire = Omit<DashboardDayWire, "projectionGeneration" | "snapshotCursor">;

/** The lane body: `{"d":<unstamped day>,"f":<facts>}`, serialized once where it was built. */
function laneDayBody(day: DashboardDayWire, facts: Omit<LaneDayFacts, "patchBasis">): { d: UnstampedDayWire; f: LaneDayFacts } {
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
function stampDashboardDay(dayJson: string, stamp: Readonly<{ day: string; descriptorHash: string; generation: number; cursor: DashboardDayWire["snapshotCursor"] }>): string {
  const head = `{"day":${JSON.stringify(stamp.day)},"descriptorHash":${JSON.stringify(stamp.descriptorHash)},`;
  if (!dayJson.startsWith(head) || !dayJson.endsWith("}")) throw new Error("queue-day-lane-body-unverified: head");
  return `${head}"projectionGeneration":${JSON.stringify(stamp.generation)},"snapshotCursor":${JSON.stringify(stamp.cursor)},${dayJson.slice(head.length)}`;
}

/** The navigation lane's day read, as the projection calls it. */
export type DashboardDayReadOptions = Readonly<{ slot?: Readonly<{ subscriberId: string; slot: string }>; signal?: AbortSignal; initialSnapshot?: true }>;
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

const DAY_LANE_ATTEMPTS = 3;

interface QueueDayReadProjection {
  health(): RunQueueProjectionHealth;
  baseline(): { generation: number; cursor: number; position: number };
  buildDay(day: string): DashboardDayWire;
  buildCount(): number;
  foldCursor(position: number): FoldCursor;
  whenFolded(position: number, signal?: AbortSignal): Promise<void>;
  recordPublishedDay(day: string, surfaces: readonly PublishedSurface[]): void;
}

export class QueueDayReads {
  constructor(
    private readonly deps: Readonly<{ dayLane?: DashboardDayLane; descriptorSetHash: Fingerprint }>,
    private readonly projection: QueueDayReadProjection,
  ) {}

  /** The replica calls this inside the navigation lane's read snapshot. */
  buildLaneDay(day: string): { d: UnstampedDayWire; f: LaneDayFacts } {
    return this.#localDay(day).body;
  }

  /** Without a lane the day is built here in the dispatching turn. */
  requestDashboardDay(day: string, request: DashboardDayReadOptions): DashboardDayRead | Promise<DashboardDayRead> {
    const health = this.projection.health();
    if (health.state === "degraded") {
      throw new ProjectionDegradedError(`the run/queue projection is degraded and refuses to serve counts: ${health.lastError ?? "unknown"}`);
    }
    const { generation, cursor: dispatchCursor } = this.projection.baseline();
    const lane = this.deps.dayLane;
    const currentGeneration = () => generation === this.projection.baseline().generation;
    if (lane === undefined) {
      const { wire, body } = this.#localDay(day);
      const { dayJson, facts } = decodeLaneDay(JSON.stringify(body));
      return { dayJson, facts, generation, dispatchCursor, foldedHere: true, wire, current: currentGeneration };
    }
    const revision = lane.processRevision();
    return lane.read(day, request).then(reply => {
      const { dayJson, facts } = decodeLaneDay(reply.body);
      return { dayJson, facts, generation, dispatchCursor, foldedHere: false, wire: undefined,
        current: () => currentGeneration() && reply.processRevision === revision && lane.processRevision() === revision };
    });
  }

  stampDay(day: string, read: DashboardDayRead, cursor: number): string {
    const baseline = this.projection.baseline();
    if (cursor === baseline.cursor && read.generation === baseline.generation && read.facts.position === baseline.position) {
      this.projection.recordPublishedDay(day, read.facts.surfaces);
    }
    return stampDashboardDay(read.dayJson, { day, descriptorHash: this.deps.descriptorSetHash, generation: read.generation,
      cursor: ProjectionCursorSchema.parse(`pc:${String(cursor)}`) });
  }

  /** A read overtaken by generation or process facts gets at most three attempts. */
  async servedDashboardDay(day: string, request: Omit<DashboardDayReadOptions, "initialSnapshot">): Promise<string> {
    const parsedDay = LocalDateSchema.parse(day);
    for (let attempt = 1; ; attempt++) {
      const read = await this.requestDashboardDay(parsedDay, request);
      if (read.foldedHere) return this.stampDay(parsedDay, read, read.dispatchCursor);
      if (read.current()) await this.projection.whenFolded(read.facts.position, request.signal);
      if (read.current()) {
        const fold = this.projection.foldCursor(read.facts.position);
        if (fold.state === "at") return this.stampDay(parsedDay, read, Math.max(fold.cursor, read.dispatchCursor));
      }
      if (attempt >= DAY_LANE_ATTEMPTS) throw new ProjectionDegradedError("queue-day-lane-read-overtaken");
    }
  }

  #localDay(day: string): { wire: DashboardDayWire; body: { d: UnstampedDayWire; f: LaneDayFacts } } {
    const builds = this.projection.buildCount();
    const wire = this.projection.buildDay(day);
    const built = this.projection.buildCount() > builds;
    const body = laneDayBody(wire, { position: this.projection.baseline().position, built,
      surfaces: wire.queueSurfaces.map(surface => ({ runId: surface.runId, status: surface.status, startedAt: surface.startedAt, row: JSON.stringify(surface) })) });
    return { wire, body };
  }
}
