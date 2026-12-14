import type { QueueSurfaceWire } from "../../../../../src/models/dashboard/projection.js";
import type * as FixtureIdentityTypes from "../../../fixtures/dashboard/fixture-identity.js";

type Status = QueueSurfaceWire["status"];

export type PipelineState = "pending" | "active" | "done" | "failed" | "skipped" | "blocked";

export interface SurfaceSeed {
  readonly seed: number;
  readonly status: Status;
  readonly title: string;
  readonly surfaceKind?: QueueSurfaceWire["surfaceKind"];
  readonly parentSeed?: number;
  readonly subtitle?: string | { absent: string };
  readonly liveMessage?: string | { absent: string };

  readonly dryRun?: boolean;

  readonly warnings?: { count: number; first: string };
  readonly pipeline?: readonly [PipelineState, PipelineState, PipelineState, PipelineState];
  readonly startedMinute?: number;
  readonly memberSeeds?: readonly number[];
  readonly memberStatuses?: readonly Status[];
}

export const GROUPS: readonly { group: SurfaceSeed; members: SurfaceSeed[] }[] = [
  {
    group: {
      seed: 20, status: "running", title: "Weekly HDH roster check (1)",
      surfaceKind: "operation", memberSeeds: [21], memberStatuses: ["running"],
      liveMessage: "1 member running", startedMinute: 30,
    },
    members: [
      { seed: 21, status: "running", title: "EID 10611004", parentSeed: 20, surfaceKind: "single", pipeline: ["active", "pending", "pending", "pending"], startedMinute: 31 },
    ],
  },
  {
    group: {
      seed: 30, status: "running", title: "New-hire lookups — batch 3",
      surfaceKind: "operation", memberSeeds: [31, 32, 33], memberStatuses: ["done", "running", "queued"],
      liveMessage: "2 of 3 members remaining", startedMinute: 28,
    },
    members: [
      { seed: 31, status: "done", title: "Alvarez, Maria", parentSeed: 30, surfaceKind: "single", pipeline: ["done", "done", "done", "skipped"], startedMinute: 29 },
      { seed: 32, status: "running", title: "EID 10480021", parentSeed: 30, surfaceKind: "single", pipeline: ["done", "active", "pending", "pending"], liveMessage: "Cross-verifying against CRM", startedMinute: 30 },
      { seed: 33, status: "queued", title: "Okafor, Chinedu", parentSeed: 30, surfaceKind: "single", startedMinute: 30 },
    ],
  },
  {
    group: {
      seed: 40, status: "awaiting-approval", title: "Rehire eligibility sweep",
      surfaceKind: "operation", memberSeeds: [41, 42, 43, 44], memberStatuses: ["done", "done", "failed", "awaiting-approval"],
      liveMessage: "1 member is waiting on you", startedMinute: 20,
    },
    members: [
      { seed: 41, status: "done", title: "EID 10120933", parentSeed: 40, surfaceKind: "single", pipeline: ["done", "done", "done", "skipped"], startedMinute: 21 },
      { seed: 42, status: "done", title: "EID 10577410", parentSeed: 40, surfaceKind: "single", pipeline: ["done", "done", "done", "skipped"], startedMinute: 21 },
      { seed: 43, status: "failed", title: "Tran, Bao", parentSeed: 40, surfaceKind: "single", pipeline: ["done", "failed", "pending", "skipped"], startedMinute: 22 },
      { seed: 44, status: "awaiting-approval", title: "Morrow, Bea", parentSeed: 40, surfaceKind: "single", pipeline: ["done", "blocked", "pending", "pending"], liveMessage: "Waiting on identity review", startedMinute: 22 },
    ],
  },
  {
    group: {
      seed: 50, status: "done", title: "Onboarding cohort — July stragglers",
      surfaceKind: "operation",
      memberSeeds: [51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62],
      memberStatuses: ["done", "done", "done", "done", "done", "done", "done", "done", "done", "done", "done", "done"],
      liveMessage: { absent: "run is terminal" }, startedMinute: 5,
    },
    members: Array.from({ length: 12 }, (_, index): SurfaceSeed => ({
      seed: 51 + index,
      status: "done",
      title: `EID 10${String(300100 + index)}`,
      parentSeed: 50,
      surfaceKind: "single",
      pipeline: ["done", "done", "done", "skipped"],
      startedMinute: 6,
    })),
  },
  {
    group: {
      seed: 70, status: "partial", title: "Separation audit — August",
      surfaceKind: "operation",
      memberSeeds: [71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83],
      memberStatuses: ["done", "done", "done", "done", "done", "done", "done", "done", "done", "failed", "failed", "cancelled", "running"],
      liveMessage: "2 members failed", startedMinute: 10,
      warnings: { count: 2, first: "member EID 10990031 replayed a checkpoint older than its freshness limit" },
    },
    members: [
      ...Array.from({ length: 9 }, (_, index): SurfaceSeed => ({
        seed: 71 + index,
        status: "done",
        title: `EID 10${String(410200 + index)}`,
        parentSeed: 70,
        surfaceKind: "single",
        pipeline: ["done", "done", "done", "skipped"],
        startedMinute: 11,
      })),
      { seed: 80, status: "failed", title: "Castillo, Ren", parentSeed: 70, surfaceKind: "single", pipeline: ["done", "failed", "pending", "skipped"], startedMinute: 12 },
      { seed: 81, status: "failed", title: "EID 10990031", parentSeed: 70, surfaceKind: "single", pipeline: ["failed", "pending", "pending", "skipped"], startedMinute: 12 },
      { seed: 82, status: "cancelled", title: "EID 10990032", parentSeed: 70, surfaceKind: "single", pipeline: ["done", "skipped", "skipped", "skipped"], startedMinute: 13 },
      { seed: 83, status: "running", title: "Haddad, Lina", parentSeed: 70, surfaceKind: "single", pipeline: ["done", "active", "pending", "pending"], startedMinute: 14 },
    ],
  },
];

export const SINGLE_SEEDS: readonly SurfaceSeed[] = [
  { seed: 1, status: "queued", title: "EID 10873698", liveMessage: { absent: "run has not started" }, startedMinute: 55 },
  { seed: 2, status: "running", title: "Sampleworker, Casefixture", liveMessage: "Searching UCPath for Sampleworker, Casefixture", pipeline: ["active", "pending", "pending", "pending"], startedMinute: 52 },
  { seed: 3, status: "done", title: "EID 10101010", subtitle: "with CRM dates", liveMessage: { absent: "run is terminal" }, pipeline: ["done", "done", "done", "done"], startedMinute: 35 },
  { seed: 4, status: "failed", title: "EID 10555001", liveMessage: { absent: "run is terminal" }, pipeline: ["done", "failed", "pending", "skipped"], startedMinute: 33 },
  { seed: 5, status: "awaiting-approval", title: "Morrow, Bea", liveMessage: "Waiting on identity review", pipeline: ["done", "blocked", "pending", "pending"], startedMinute: 47 },
  { seed: 6, status: "blocked", title: "EID 10777012", subtitle: { absent: "no subtitle was derived for this input" }, liveMessage: "A write to UCPath is parked pending proof", pipeline: ["done", "active", "pending", "pending"], startedMinute: 44 },
  { seed: 7, status: "cancelled", title: "EID 10222009", liveMessage: { absent: "run is terminal" }, pipeline: ["done", "skipped", "skipped", "skipped"], startedMinute: 26 },
  { seed: 8, status: "partial", title: "EID 10333015", subtitle: "with CRM dates", liveMessage: { absent: "run is terminal" }, pipeline: ["done", "done", "done", "failed"], startedMinute: 24, warnings: { count: 3, first: "CRM separation dates were replayed from a checkpoint older than the freshness limit" } },
  { seed: 9, status: "queued", title: "EID 10873698", surfaceKind: "preview", subtitle: "preview", liveMessage: { absent: "preview rows do not execute" }, startedMinute: 57, dryRun: true },
];

type WorkerSetup = Pick<typeof FixtureIdentityTypes, "at" | "uuidOf" | "traceOf" | "WORKFLOW_ID">;

function activeWorkers({ at, uuidOf, traceOf, WORKFLOW_ID }: WorkerSetup) {
  return [
    {
      workerId: "person-lookup-worker-1",
      member: { workflowId: WORKFLOW_ID, workerId: "person-lookup-worker-1", ordinal: 1, poolIndex: 1 },
      workflowId: WORKFLOW_ID,
      state: "running",
      directive: "run",
      startedAt: at(12),
      currentRun: { state: "present", runId: uuidOf(2), traceId: traceOf(2) },
      browserRequirements: { state: "present", systems: ["crm", "ucpath"] },
      browsers: [
        { sessionId: uuidOf(901), system: "ucpath", openedAt: at(13) },
        { sessionId: uuidOf(902), system: "crm", openedAt: at(21) },
      ],
      controls: { basis: { state: "present", value: { lifetimeId: uuidOf(964), version: 14 } } },
      revision: 1,
    },
    {
      workerId: "person-lookup-worker-2",
      member: { workflowId: WORKFLOW_ID, workerId: "person-lookup-worker-2", ordinal: 2, poolIndex: 2 },
      workflowId: WORKFLOW_ID,
      state: "idle",
      directive: "run",
      startedAt: at(9),
      currentRun: { state: "absent", reason: "no claimable work at this priority" },
      browserRequirements: { state: "present", systems: ["crm", "ucpath"] },
      browsers: [{ sessionId: uuidOf(903), system: "ucpath", openedAt: at(10) }],
      controls: { basis: { state: "present", value: { lifetimeId: uuidOf(959), version: 9 } } },
      revision: 1,
    },
  ];
}

export function workerCards(setup: WorkerSetup) {
  const { at, uuidOf, WORKFLOW_ID } = setup;
  return [
    ...activeWorkers(setup),
    {
      workerId: "person-lookup-worker-3",
      member: { workflowId: WORKFLOW_ID, workerId: "person-lookup-worker-3", ordinal: 3, poolIndex: 3 },
      workflowId: WORKFLOW_ID,
      state: "starting",
      directive: "run",
      startedAt: at(46),
      currentRun: { state: "absent", reason: "no claimed run" },
      browserRequirements: { state: "present", systems: ["crm", "ucpath"] },
      browsers: [],
      controls: { basis: { state: "present", value: { lifetimeId: uuidOf(951), version: 1 } } },
      revision: 1,
    },
    {
      workerId: "person-lookup-worker-4",
      member: { workflowId: WORKFLOW_ID, workerId: "person-lookup-worker-4", ordinal: 4, poolIndex: 4 },
      workflowId: WORKFLOW_ID,
      state: "failed",
      directive: "run",
      startedAt: at(5),
      endedAt: at(33),
      stopReason: "crashed",
      currentRun: { state: "absent", reason: "worker stopped" },
      browserRequirements: { state: "present", systems: ["crm", "ucpath"] },
      browsers: [],
      controls: { basis: { state: "present", value: { lifetimeId: uuidOf(956), version: 6 } } },
      revision: 3,
    },
    {
      workerId: "person-lookup-worker-5",
      member: { workflowId: WORKFLOW_ID, workerId: "person-lookup-worker-5", ordinal: 5, poolIndex: 5 },
      workflowId: WORKFLOW_ID,
      state: "idle",
      directive: "pause",
      startedAt: at(2),
      currentRun: { state: "absent", reason: "no claimable work at this priority" },
      browserRequirements: { state: "present", systems: ["crm", "ucpath"] },
      browsers: [],
      controls: { basis: { state: "present", value: { lifetimeId: uuidOf(954), version: 4 } } },
      revision: 1,
    },
  ];
}
