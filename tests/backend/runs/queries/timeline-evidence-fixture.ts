import { z } from "zod";
import type { RunDetailDescriptorView } from "../../../../src/backend/runs/queries/run-detail.js";
import { buildRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { ScenarioIdSchema, taskId } from "../../../../src/rules/identity/ids.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { HASH_A } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { claimEventOf, instantOffsetOf, queuedEventOf, runRecordOf, traceOf, uuidOf, type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";

const FixtureInput = z.strictObject({ name: z.string().min(1) });
const FixtureCanonicalInput = defineCanonicalInput(
  FixtureInput,
  z.strictObject({ name: z.string().min(1) }),
  [{ name: "Sampleworker, Casefixture" }],
);
const SCENARIO = ScenarioIdSchema.parse("ocr/capability-wiring-happy");

function fixtureContract(id: string, title: string) {
  return defineTaskContract({
    id: taskId(`ucpath/${id}`),
    title,
    effect: "read",
    input: z.strictObject({ name: z.string().min(1) }),
    output: z.strictObject({ value: z.string().min(1) }),
    errorCodes: ["provider-unavailable"] as const,
    subject: { kind: "none", reason: "timeline category fixture" },
    scenarios: [SCENARIO],
    freshness: { defaultMaxAgeMs: Number.POSITIVE_INFINITY, defaultOverride: "forbidden" },
    provenance: { default: "live" },
    example: { value: "v" },
  });
}

const READ_ONE = fixtureContract("read-timeline-one", "Read one");
const READ_TWO = fixtureContract("read-timeline-two", "Read two");

export function descriptorWith(
  timeline?: readonly Readonly<{ key: string; label: string; nodes: readonly string[] }>[],
) {
  return descriptorNamed("timeline-fixture", "tf", "first", timeline);
}

export function descriptorNamed<First extends string>(
  id: string,
  code: string,
  first: First,
  timeline?: readonly Readonly<{ key: string; label: string; nodes: readonly string[] }>[],
) {
  const fixtureFlow = flow(FixtureInput)
    .step(first, READ_ONE, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => ({ name: input.name }) })
    .step("second", READ_TWO, { dependsOn: [first], replay: "checkpoint", bind: ({ input }) => ({ name: input.name }) })
    .build({
      schema: z.strictObject({ done: z.boolean() }),
      dependsOn: ["second"],
      derive: () => ({ done: true }),
    });
  return defineWorkflowDescriptor({
    id,
    version: 1,
    contractFingerprint: HASH_A,
    code,
    label: "Timeline fixture",
    icon: "Search",
    category: "operations",
    canonicalInput: FixtureCanonicalInput,
    inputSubject: "name",
    surface: { shape: "single" },
    enqueue: "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    details: [],
    identity: { matchKey: (input: z.output<typeof FixtureInput>) => `name:${input.name}` },
    presentation: { title: (input: z.output<typeof FixtureInput>) => input.name },
    scenarios: ["wiring-projection/happy"],
    ...(timeline === undefined ? {} : { timeline }),
    flow: fixtureFlow,
  });
}

export const CATEGORIES: NonNullable<RunDetailDescriptorView["timeline"]> = [
  { key: "extraction", label: "Kuali extraction", nodes: [{ id: "document", label: "Separation Document" }, { id: "plan", label: "Separation Plan" }] },
  { key: "identity", label: "Identity check", nodes: [{ id: "comparison", label: "Identity Comparison" }, { id: "identity-approval", label: "Identity Approval" }] },
  { key: "timecard", label: "Kronos timecard", nodes: [{ id: "timecard", label: "Timecard" }] },
];

export function detailOf(w: DashboardWorld, timeline?: NonNullable<RunDetailDescriptorView["timeline"]>, seed = 1) {
  return buildRunDetail(
    { runReader: w.runReader, timeline: w.timeline,
      stateRoot: w.stateRoot,
      projection: w.projection,
      authority: w.authority,
      descriptors: { resolve: () => (timeline === undefined ? { details: [] } : { details: [], version: 1, contractFingerprint: HASH_A, timeline }) },
    },
    uuidOf(seed),
  );
}

export function spanBase(seed: number, node: string, attempt = 1) {
  return {
    workflow: "person-lookup" as const,
    runId: uuidOf(seed),
    traceId: traceOf(seed),
    spanPath: `${traceOf(seed)}/${node}#${String(attempt)}`,
    parentSpanPath: traceOf(seed),
    attempt: 1,
    kind: "task" as const,
  };
}

export function ranFor(w: DashboardWorld, node: string, ms: number, { outcome = "done", attempt = 1 }: { outcome?: "done" | "failed"; attempt?: number } = {}): void {
  w.writer.emit({ ...spanBase(1, node, attempt), t: "span.started", ts: w.clock.now().toISOString(), name: node });
  w.clock.advanceWall(ms);
  w.writer.emit({ ...spanBase(1, node, attempt), t: "span.ended", ts: w.clock.now().toISOString(), outcome });
}

export function seedRun(w: DashboardWorld, seed = 1): void {
  queuedEventOf(w, { seed });
  claimEventOf(w, seed);
}

export function checkpointOf(
  w: DashboardWorld,
  input: Readonly<{ nodeId: string; runSeed: number; attempt?: number; claimGeneration?: number }>,
): void {
  w.authority.putCheckpoint(RunCheckpointRecordSchema.parse({
    workflowId: "person-lookup",
    itemId: uuidOf(1 + 5000),
    nodeId: input.nodeId,
    attempt: input.attempt ?? 8,
    claimGeneration: input.claimGeneration ?? 1,
    runId: uuidOf(input.runSeed),
    output: { schemaHash: HASH_A, value: { value: "on file" } },
    descriptorVersion: 1,
    contractFingerprint: HASH_A,
    implFingerprint: HASH_A,
    provenance: [],
    writtenAt: instantOffsetOf(0, 1_000),
  }));
}

export function terminal(w: DashboardWorld, outcome: "done" | "failed"): void {
  w.authority.put(runRecordOf({
    seed: 1,
    lifecycle: {
      state: "terminal",
      outcome,
      endedAt: instantOffsetOf(0, 90_000),
      ...(outcome === "failed" ? { failureId: uuidOf(9001) } : {}),
    },
  }));
}

export const SEED = 1;
export const NODE = "timecard-search";
const SPAN_PATH = `${traceOf(SEED)}/${NODE}#1`;

export function deps(w: DashboardWorld) {
  return { runReader: w.runReader, timeline: w.timeline,
    stateRoot: w.stateRoot,
    projection: w.projection,
    authority: w.authority,
    descriptors: { resolve: () => undefined },
  };
}

export function executeOnce(w: DashboardWorld, pid: number, ms: number, attempt = 1): void {
  const writer = createTimelineEmitter({ repository: w.timeline, clock: w.clock, pid });
  const base = {
    workflow: "person-lookup" as const,
    runId: uuidOf(SEED),
    traceId: traceOf(SEED),
    attempt,
    spanPath: SPAN_PATH,
    parentSpanPath: traceOf(SEED),
    kind: "task" as const,
  };
  writer.emit({ ...base, t: "span.started", ts: w.clock.now().toISOString(), name: NODE });
  w.clock.advanceWall(ms);
  writer.emit({ ...base, t: "span.ended", ts: w.clock.now().toISOString(), outcome: "done" });
  w.clock.advanceWall(1_000);
  w.projection.ingestFromTimeline();
}
