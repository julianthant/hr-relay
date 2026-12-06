import { afterAll, afterEach } from "vitest";
import { createProfileFixtureSet } from "../admission-fixture.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { readFixtureTimeline } from "../storage/captured-logs.js";
import assert from "node:assert/strict";
import { testRunLifecycle, testWorkerPorts } from "../../fixtures/run-lifecycle-fixtures.js";
import { z } from "zod";
import type { RunExecutorDependencies } from "../../../../src/backend/runtime/execution/run-execution-contract.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import type { StepManualDeclaration } from "../../../../src/models/workflow/step-omission.js";
import { ScenarioIdSchema, taskId, TraceIdSchema } from "../../../../src/rules/identity/ids.js";
import { HASH_A } from "../../fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineServiceStore, defineTaskStoreRegistry } from "../../../../src/workflow-kit/task-registry.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { defineWorkflowDescriptor, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import {
  happySessionHarness,
  ManualScheduler,
  openAuthorityHarness,
  recordingLogger,
  sessionManagerFor,
} from "../phase1f-executor-harness.js";

const SCENARIO = ScenarioIdSchema.parse("ocr/step-omission-happy");

export const FixtureInput = z.strictObject({ name: z.string().min(1) });
export const FixtureCanonicalInput = defineCanonicalInput(
  FixtureInput,
  z.strictObject({ name: z.string().min(1) }),
  [{ name: "Sampleworker, Casefixture" }],
);
export const FixtureIo = z.strictObject({ disposition: z.string().min(1), providerState: z.string().min(1) });
export const fixtureContract = defineTaskContract({
  id: taskId("ocr/extract-form-page"),
  title: "Step omission fixture task",
  effect: "read",
  input: z.strictObject({ disposition: z.string().min(1) }),
  output: FixtureIo,
  errorCodes: ["provider-unavailable"] as const,
  subject: { kind: "none", reason: "step omission fixture" },
  scenarios: [SCENARIO],
  freshness: { defaultMaxAgeMs: 0 },
  provenance: { default: "live" },
  example: { disposition: "observed", providerState: "observed!" },
});

function createFixtureStores(invocations: string[]) {
  const fixtureTask = defineTask(fixtureContract, {
    sessions: [],
    async run({ input, ctx }) {
      invocations.push(input.disposition);
      const providerState = `${input.disposition}!`;
      ctx.recordData([
        { direction: "read", field: "disposition", value: input.disposition },
        { direction: "read", field: "providerState", value: providerState },
      ]);
      return { disposition: input.disposition, providerState };
    },
  });

  return defineTaskStoreRegistry([defineServiceStore("ocr", { fixture: fixtureTask })], {
    scenarioIds: [SCENARIO],
    tasks: [{ id: fixtureContract.id, effect: fixtureContract.effect }],
  });
}

function fixtureDescriptor(
  foldScopesAsserted: (readonly string[] | undefined)[],
  { id, code }: { id: string; code: string },
  manual: StepManualDeclaration,
  artifactProjections?: readonly Readonly<{
    id: string;
    source: Readonly<{ nodeId: "read" | "fold"; fieldPath: string }>;
    keyFields: readonly [string, ...string[]];
    sink: "xlsx-retention";
    blocking: true;
  }>[],
) {
  const fixtureFlow = flow(FixtureInput)
    .step("read", fixtureContract, { dependsOn: [], replay: "checkpoint", bind: () => ({ disposition: "observed" }) })
    .step("fold", fixtureContract, {
      dependsOn: ["read"],
      replay: "checkpoint",
      bind: ({ outputs, asserted }) => { foldScopesAsserted.push(asserted); return { disposition: outputs.read.providerState }; },
    })
    .build({
      schema: z.strictObject({ folded: z.string().min(1) }),
      dependsOn: ["read", "fold"],
      derive: ({ outputs }) => ({ folded: outputs.fold.providerState }),
    });
  return defineWorkflowDescriptor({
    id,
    version: 1,
    contractFingerprint: HASH_A,
    code,
    label: "Step omission fixture",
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
    scenarios: [`${id}/happy`],
    timeline: [
      { key: "reading", label: "Reading", nodes: ["read"], manual },
      { key: "folding", label: "Folding", nodes: ["fold"] },
    ],
    flow: fixtureFlow,
    ...(artifactProjections === undefined ? {} : { artifactProjections }),
  });
}

export const FORM = { fields: [{ key: "value", label: "Value", kind: "text" as const }] };

async function openExecutorHarness(
  { profileFixtures, disposers, registry }: {
    profileFixtures: ReturnType<typeof createProfileFixtureSet>;
    disposers: (() => void | Promise<void>)[];
    registry: ReturnType<typeof createFixtureStores>;
  },
  descriptor: AnyWorkflowDescriptor,
) {
  const authority = await openAuthorityHarness(profileFixtures.create);
  disposers.push(authority.dispose);
  testWorkerPorts(authority.database, authority.clock, { path: authority.path, descriptor, poolIndex: 1 });
  const emitter = {
    emitter: createTimelineEmitter({ repository: authority.database.authority.timelineEvents, clock: authority.clock }),
    events: () => readFixtureTimeline(authority.database).flatMap((record) =>
      record.payload.kind === "span" ? [record.payload.event] : []),
  };
  const deps: RunExecutorDependencies = {
    lifecycle: testRunLifecycle(authority.database, authority.clock),
    descriptor,
    stores: registry,
    authority: authority.database,
    sessions: await sessionManagerFor(happySessionHarness(), authority.clock),
    emitter: emitter.emitter,
    clock: authority.clock,
    ids: sequentialIdFactory("a"),
    scheduler: new ManualScheduler(authority.clock, 0),
    taskDeadlineMs: 60_000,
    log: recordingLogger().log,
  };
  return { authority, emitter, deps };
}

export function queuedRunFor(descriptor: AnyWorkflowDescriptor, stepOmissions?: readonly { step: string; facts: Record<string, unknown> }[]) {
  return {
    ...QUEUED_RUN,
    envelope: {
      ...QUEUED_RUN.envelope,
      workflow: descriptor.id,
      traceId: TraceIdSchema.parse(`${descriptor.code}-170000-2222`),
      contractFingerprint: descriptor.contractFingerprint,
      resolvedInstance: {},
      ...(stepOmissions === undefined ? {} : { stepOmissions }),
    },
    input: {
      raw: { name: "Sampleworker, Casefixture" },
      parsed: { protectedBindings: [], schemaHash: deriveSchemaHash(descriptor.canonicalInput, "output"), value: { name: "Sampleworker, Casefixture" } },
      ingressSchemaHash: HASH_A,
    },
  };
}

export function claim(database: AuthorityDatabase, descriptor: AnyWorkflowDescriptor): {
  run: RunRecord;
  claim: { workerId: string; claimGeneration: number };
} {
  const workerId = database.authority.workerSlots.list(descriptor.id).find(slot => slot.retiredAt === null)?.workerId;
  assert.ok(workerId);
  const claimMember1 = database.authority.workerSlots.get(workerId);
  if (claimMember1 === undefined) throw new Error("fixture-claim-member-required");
  const claimed = database.authority.runs.claimNext({ workflow: descriptor.id,
    workerId,
    now: new Date("2026-09-01T09:00:00.000Z").toISOString(),
  });
  if (claimed.state !== "claimed") throw new Error(`claim outcome was ${claimed.state}`);
  return { run: claimed.run, claim: { workerId, claimGeneration: claimed.run.claimGeneration } };
}

export function createRunExecutorFixture() {
  const profileFixtures = createProfileFixtureSet();
  afterAll(() => profileFixtures.close());

  const disposers: (() => void | Promise<void>)[] = [];
  afterEach(async () => {
    for (const dispose of disposers.splice(0)) await dispose();
  });

  const invocations: string[] = [];
  const foldScopesAsserted: (readonly string[] | undefined)[] = [];
  const projectingDescriptor = fixtureDescriptor(
    foldScopesAsserted,
    { id: "omission-projecting", code: "op" },
    { form: FORM, produces: { read: ({ facts }) => ({ disposition: facts.value, providerState: facts.value }) }, skips: [] },
    [{
      id: "retention-row",
      source: { nodeId: "read", fieldPath: "disposition" },
      keyFields: ["disposition"],
      sink: "xlsx-retention",
      blocking: true,
    }],
  );

  return {
    harnessFor: openExecutorHarness.bind(undefined, { profileFixtures, disposers, registry: createFixtureStores(invocations) }),
    fixtureDescriptor: fixtureDescriptor.bind(undefined, foldScopesAsserted),
    projectingDescriptor,
    invocations,
    foldScopesAsserted,
  };
}
