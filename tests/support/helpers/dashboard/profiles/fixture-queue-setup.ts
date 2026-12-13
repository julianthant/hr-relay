import { personLookupDescriptor } from "../../registered-workflows.js";
import { DashboardDayWireSchema, QueueSurfaceWireSchema, type DashboardDayWire, type QueueSurfaceWire } from "../../../../../src/models/dashboard/projection.js";
import { isQueueTopLevel } from "../../../../../src/models/dashboard/queue-parent.js";
import { queueRowActions } from "../../../../../src/backend/runs/projections/queue-row-actions.js";
import type * as FixtureIdentityTypes from "../../../fixtures/dashboard/fixture-identity.js";
import { GROUPS, SINGLE_SEEDS, workerCards, type PipelineState, type SurfaceSeed } from "./fixture-queue-seeds.js";

export type Status = QueueSurfaceWire["status"];

type Setup = {
  at: typeof FixtureIdentityTypes.at;
  CONFIG_FINGERPRINT: typeof FixtureIdentityTypes.CONFIG_FINGERPRINT;
  FIXTURE_APP_VERSION: typeof FixtureIdentityTypes.FIXTURE_APP_VERSION;
  FIXTURE_DAY: typeof FixtureIdentityTypes.FIXTURE_DAY;
  FIXTURE_DESCRIPTOR_HASH: typeof FixtureIdentityTypes.FIXTURE_DESCRIPTOR_HASH;
  traceOf: typeof FixtureIdentityTypes.traceOf;
  uuidOf: typeof FixtureIdentityTypes.uuidOf;
  WORKFLOW_ID: typeof FixtureIdentityTypes.WORKFLOW_ID;
};

const PIPELINE_NODES = [
  ["searching", "searching"],
  ["cross-verify", "Cross Verification"],
  ["active-status", "Active Status"],
  ["crm-dates", "CRM Dates"],
] as const;

function pipeline(states: readonly [PipelineState, PipelineState, PipelineState, PipelineState]) {
  return PIPELINE_NODES.map(([id, label], index) => ({ id, label, state: states[index] }));
}

const TERMINAL: ReadonlySet<Status> = new Set(["done", "failed", "cancelled", "partial"]);

function present(value: string) {
  return { state: "present", value } as const;
}

function absent(reason: string) {
  return { state: "absent", reason } as const;
}

function surfaceIdentity({ CONFIG_FINGERPRINT, FIXTURE_APP_VERSION, FIXTURE_DAY, FIXTURE_DESCRIPTOR_HASH, traceOf, uuidOf, WORKFLOW_ID }: Setup, input: SurfaceSeed, parent?: SurfaceSeed) {
  return {
    runId: uuidOf(input.seed),
    itemId: uuidOf(input.seed + 5000),
    workflowId: WORKFLOW_ID,
    traceId: traceOf(input.seed),
    attempt: 1,
    parent: parent === undefined ? null : { runId: uuidOf(parent.seed), visibility: "inline", partitionDay: FIXTURE_DAY,
      workflowId: WORKFLOW_ID, label: personLookupDescriptor.label, title: parent.title,
      panelKind: parent.surfaceKind === "operation" ? "group" : "run", status: parent.status },
    actorId: "local-operator",

    appVersion: input.seed === 4
      ? { state: "absent", reason: "No app build is recorded for this fixture." }
      : { state: "present", value: FIXTURE_APP_VERSION },
    descriptorVersion: 1,
    descriptorHash: FIXTURE_DESCRIPTOR_HASH,
    configFingerprint: CONFIG_FINGERPRINT,
    resolvedInstances: [
      { system: "ucpath", instance: "prod" },
      { system: "crm", instance: "prod" },
    ],

    dryRun: input.dryRun ?? false,
    priority: input.seed === 9 ? "bulk" : "interactive",

    runNumber: input.seed === 4
      ? { state: "absent", reason: "No run number is recorded for this fixture." }
      : { state: "present", value: input.seed },

    session: { state: "absent", reason: "This fixture has no run session." },
    linkedRuns: [],
  };
}

function surfaceTiming({ at }: Setup, input: SurfaceSeed) {
  const startedMinute = input.startedMinute ?? 40;

  const settledMinute = Math.min(startedMinute + 2 + (input.seed % 5), 59);
  const gateOpenedAt = input.status === "awaiting-approval"
    ? present(at(Math.min(startedMinute + 2, 59)))
    : absent(`run is ${input.status} and is not waiting on a gate`);
  return {
    facts: TERMINAL.has(input.status)
      ? { state: "absent", reason: "this run's evidence receipt records no output fact" }
      : { state: "absent", reason: `run is ${input.status} and has not produced a terminal result` },
    startedAt: at(startedMinute),

    updatedAt: at(settledMinute),
    endedAt: TERMINAL.has(input.status)
      ? { state: "present", value: at(settledMinute) }
      : { state: "absent", reason: `run is ${input.status} and has not ended` },
    gateOpenedAt,
  };
}

function surfaceLabels(input: SurfaceSeed) {
  const subtitle = input.subtitle === undefined
    ? present("person lookup")
    : typeof input.subtitle === "string"
      ? present(input.subtitle)
      : absent(input.subtitle.absent);
  const liveMessage = input.liveMessage === undefined
    ? absent("no live message is being emitted")
    : typeof input.liveMessage === "string"
      ? present(input.liveMessage)
      : absent(input.liveMessage.absent);
  const warnings = input.warnings === undefined
    ? absent(
      TERMINAL.has(input.status)
        ? "this run's evidence receipt records no warning"
        : `run is ${input.status} and has not produced a terminal result`,
    )
    : { state: "present", count: input.warnings.count, first: input.warnings.first } as const;
  return { subtitle, liveMessage, warnings };
}

function operationMembers(input: SurfaceSeed, uuidOf: Setup["uuidOf"]) {
  const memberSeeds = input.memberSeeds ?? [];
  const memberStatuses = input.memberStatuses ?? [];
  const terminal = memberStatuses.filter((status) => TERMINAL.has(status)).length;
  const failed = memberStatuses.filter((status) => status === "failed").length;
  return {
    surfaceKind: "operation",
    memberRunIds: memberSeeds.map((seed) => uuidOf(seed)),
    memberRollup: { total: memberSeeds.length, terminal, failed },
    memberPreview: memberSeeds.length === 0
      ? { state: "absent", reason: "this group has fanned out to no members yet" }
      : { state: "present", value: memberSeeds.length === 1 ? "EID 10873698" : `EID 10873698 +${String(memberSeeds.length - 1)} more` },
  };
}

function surfaceOf(setup: Setup, input: SurfaceSeed, parent?: SurfaceSeed): Record<string, unknown> {
  const { uuidOf } = setup;
  const kind = input.surfaceKind ?? "single";
  const { subtitle, liveMessage, warnings } = surfaceLabels(input);
  const base = {
    ...surfaceIdentity(setup, input, parent),
    ...surfaceTiming(setup, input),
    operatorWait: { state: "absent" },
    title: input.title,

    displayName: { state: "absent", reason: "the operator has not renamed this run" },
    subtitle,
    status: input.status,
    liveMessage,
    warnings,
    pipeline: pipeline(input.pipeline ?? ["pending", "pending", "pending", "pending"]),
    panelKind: kind === "operation" ? "group" : input.parentSeed === undefined ? "run" : "member",
    availableSections: input.status === "failed"
      ? ["logs", "receipt", "context-data", "context-attempts", "failure"]
      : ["logs", "receipt", "context-data", "context-attempts"],

    actions: queueRowActions(personLookupDescriptor.actions, {
      status: input.status,
      rowRevision: input.seed,
      dryRun: input.dryRun ?? false,
      isChild: input.parentSeed !== undefined,
      parkedWrite: false,
      memberCount: kind === "operation" ? (input.memberSeeds ?? []).length : 0,
      isMember: input.parentSeed !== undefined,

      named: false,
      hasReviewPanel: personLookupDescriptor.capabilities?.review ?? false,
    }),
    rowRevision: input.seed,
  };
  if (kind === "operation") return { ...base, ...operationMembers(input, uuidOf) };
  return { ...base, surfaceKind: kind };
}

const countableSurfaces = (surfaces: readonly Record<string, unknown>[]): Record<string, unknown>[] =>
  surfaces.filter(surface => isQueueTopLevel(QueueSurfaceWireSchema.parse(surface)));

const TOP_LEVEL_COUNT = SINGLE_SEEDS.length + GROUPS.length;

function statusCountsOf(surfaces: readonly { status: string }[]): { status: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const surface of surfaces) {
    counts.set(surface.status, (counts.get(surface.status) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([status, count]) => ({ status, count }));
}

function fixtureIds({ uuidOf }: Setup) {
  const FIXTURE_IDS = Object.freeze({
    queuedRun: uuidOf(1),
    runningRun: uuidOf(2),
    doneRun: uuidOf(3),
    failedRun: uuidOf(4),
    openGateRun: uuidOf(5),

    gateNameMismatchRun: uuidOf(44),
    parkedRun: uuidOf(6),
    cancelledRun: uuidOf(7),
    partialRun: uuidOf(8),
    previewRun: uuidOf(9),
    groupOf1: uuidOf(20),
    groupOf3: uuidOf(30),
    groupOf4: uuidOf(40),
    groupOf12: uuidOf(50),
    groupOf13: uuidOf(70),
    memberRun: uuidOf(31),

    conflictRun: uuidOf(5),
    rejectedRun: uuidOf(7),
    failureId: uuidOf(904),
  });
  return FIXTURE_IDS;
}

export function createFixtureQueueSetup(setup: Setup) {
  const { at, FIXTURE_DAY, FIXTURE_DESCRIPTOR_HASH, WORKFLOW_ID } = setup;
  const rawSurfaces: Record<string, unknown>[] = [
    ...SINGLE_SEEDS.map((seed) => surfaceOf(setup, seed)),
    ...GROUPS.flatMap(({ group, members }) => [surfaceOf(setup, group), ...members.map((member) => surfaceOf(setup, member, group))]),
  ];
  const FIXTURE_DAY_WIRE: DashboardDayWire = DashboardDayWireSchema.parse({
    day: FIXTURE_DAY,
    descriptorHash: FIXTURE_DESCRIPTOR_HASH,
    projectionGeneration: 1,
    snapshotCursor: "pc:1",
    monthCounts: [
      { day: "2026-08-01", count: 6 },
      { day: "2026-08-02", count: 9 },
      { day: FIXTURE_DAY, count: TOP_LEVEL_COUNT },
    ],

    workflowCounts: [{
      workflowId: WORKFLOW_ID,
      count: countableSurfaces(rawSurfaces).length,
      statusCounts: statusCountsOf(countableSurfaces(rawSurfaces) as { status: string }[]),
    }],
    statusCounts: statusCountsOf(countableSurfaces(rawSurfaces) as { status: string }[]),
    queueSurfaces: rawSurfaces,

    workerPools: [],
    workerAuthority: { state: "present", members: ["running", "idle", "starting", "failed", "paused"].map((phase, index) => ({
      workerId: `person-lookup-worker-${String(index + 1)}`, workflow: WORKFLOW_ID,
      ordinal: index + 1, poolIndex: index + 1, paused: phase === "paused", retiredAt: null, createdAt: at(0), updatedAt: at(0),
    })) },
    workerCards: workerCards(setup),
  });
  return { absent, FIXTURE_DAY_WIRE, FIXTURE_IDS: fixtureIds(setup) };
}
