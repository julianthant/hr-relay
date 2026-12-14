import { defineTask } from "../../../../src/workflow-kit/task.js";
import { type defineTaskStoreRegistry } from "../../../../src/workflow-kit/task-registry.js";
import { testRunLifecycle, testWorkerPorts } from "../../fixtures/run-lifecycle-fixtures.js";
import { z } from "zod";
import type { RunExecutorDependencies } from "../../../../src/backend/runtime/execution/run-execution-contract.js";
import type { RunProviderWiring } from "../../../../src/backend/runtime/execution/run-execution-task.js";
import { type RunRecord } from "../../../../src/models/run/record.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { FingerprintSchema, ScenarioIdSchema, taskId, TraceIdSchema } from "../../../../src/rules/identity/ids.js";
import { type ContentAddressedArtifactWriter } from "../../../../src/workflow-kit/artifacts.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { HASH_A } from "../../fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { happySessionHarness, ManualScheduler, openAuthorityHarness, recordingEmitter, recordingLogger, sessionManagerFor } from "../phase1f-executor-harness.js";

function fixtureInputs() {
  const FixtureInput = z.strictObject({ name: z.string().min(1) });

  const FixtureCanonicalInput = defineCanonicalInput(
    FixtureInput,
    z.strictObject({ name: z.string().min(1) }),
    [{ name: "Sampleworker, Casefixture" }],
  );

  function descriptorMeta(id: string, code: string) {
    return {
      id,
      version: 1,
      contractFingerprint: HASH_A,
      code,
      label: "Capability wiring fixture",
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
    } as const;
  }
  return { FixtureInput, descriptorMeta };
}

function refusalContracts(SCENARIO: ReturnType<typeof ScenarioIdSchema.parse>, { FixtureInput }: ReturnType<typeof fixtureInputs>) {
  const FixtureOutput = z.strictObject({ value: z.string().min(1) });
  const PublicationApprovalSchema = z.strictObject({ approved: z.boolean() });

  const providersOnlyContract = defineTaskContract({
    id: taskId("ocr/extract-form-page"),
    title: "Providers refusal fixture",
    effect: "read",
    input: FixtureInput,
    output: FixtureOutput,
    errorCodes: ["provider-unavailable"] as const,
    providers: ["geocode.census"] as const,
    subject: { kind: "none", reason: "executor capability wiring fixture" },
    scenarios: [SCENARIO],
    freshness: { defaultMaxAgeMs: 0 },
    provenance: { default: "live" },
    example: { value: "fixture" },
  });

  const artifactsOnlyContract = defineTaskContract({
    id: taskId("ocr/extract-form-page"),
    title: "Artifacts refusal fixture",
    effect: "read",
    input: FixtureInput,
    output: FixtureOutput,
    errorCodes: ["provider-unavailable"] as const,
    artifacts: "content-addressed",
    subject: { kind: "none", reason: "executor capability wiring fixture" },
    scenarios: [SCENARIO],
    freshness: { defaultMaxAgeMs: 0 },
    provenance: { default: "live" },
    example: { value: "fixture" },
  });
  return { providersOnlyContract, artifactsOnlyContract, FixtureOutput, PublicationApprovalSchema };
}

function wiredCapability(SCENARIO: ReturnType<typeof ScenarioIdSchema.parse>, { FixtureInput }: ReturnType<typeof fixtureInputs>) {
  const WiredOutput = z.strictObject({
    providerState: z.string().min(1),
    artifactSha: z.string().min(1),
    artifactBytes: z.number().int().nonnegative(),
  });

  return defineTaskContract({
    id: taskId("ocr/extract-form-page"),
    title: "Wired capability fixture",
    effect: "read",
    input: FixtureInput,
    output: WiredOutput,
    errorCodes: ["provider-unavailable"] as const,
    providers: ["geocode.census"] as const,
    artifacts: "content-addressed",
    subject: { kind: "none", reason: "executor capability wiring fixture" },
    scenarios: [SCENARIO],
    freshness: { defaultMaxAgeMs: 0 },
    provenance: { default: "live" },
    example: { providerState: "produced", artifactSha: HASH_A, artifactBytes: 1 },
  });
}

async function byteLength(stream: AsyncIterable<unknown>): Promise<number> {
  let total = 0;
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) throw new Error("artifact stream yielded a non-byte chunk");
    total += chunk.byteLength;
  }
  return total;
}

function fixtureDescriptor({ FixtureInput, descriptorMeta }: ReturnType<typeof fixtureInputs>, id: string, code: string, contract:
  | ReturnType<typeof refusalContracts>["providersOnlyContract"]
  | ReturnType<typeof refusalContracts>["artifactsOnlyContract"]
  | ReturnType<typeof wiredCapability>) {
  const fixtureFlow = flow(FixtureInput)
    .step("extract", contract, {
      dependsOn: [],
      replay: "checkpoint",
      bind: ({ input }) => ({ name: input.name }),
    })
    .build({
      schema: z.strictObject({ done: z.boolean() }),
      dependsOn: ["extract"],
      derive: () => ({ done: true }),
    });
  return defineWorkflowDescriptor({ ...descriptorMeta(id, code), flow: fixtureFlow });
}

function publicationFlows({ FixtureInput, descriptorMeta }: ReturnType<typeof fixtureInputs>, { providersOnlyContract, PublicationApprovalSchema }: ReturnType<typeof refusalContracts>) {
  function publicationDescriptor(id: string, code: string, replay: "checkpoint" | "always-rerun" = "checkpoint") {
    const fixtureFlow = flow(FixtureInput)
      .step("extract", providersOnlyContract, {
        dependsOn: [],
        replay,
        dryRun: "stop-before-publish",
        bind: ({ input }) => ({ name: input.name === "invalid-bound" ? "" : input.name }),
      })
      .step("after", providersOnlyContract, { dependsOn: ["extract"], replay: "checkpoint", bind: ({ input }) => ({ name: input.name }) })
      .build({
        schema: z.strictObject({ done: z.boolean() }),
        dependsOn: ["after"],
        derive: () => ({ done: true }),
      });
    return defineWorkflowDescriptor({ ...descriptorMeta(id, code), flow: fixtureFlow });
  }

  function publicationGateDescriptor(id: string, code: string, replay: "checkpoint" | "always-rerun" = "checkpoint") {
    const fixtureFlow = flow(FixtureInput)
      .step("read", providersOnlyContract, { dependsOn: [], replay: "checkpoint", bind: () => ({ name: "read" }) })
      .step("extract", providersOnlyContract, { dependsOn: [], replay, dryRun: "stop-before-publish", bind: () => ({ name: "extract" }) })
      .step("after", providersOnlyContract, { dependsOn: ["extract"], replay: "checkpoint", bind: () => ({ name: "after" }) })
      .gate("approval", { dependsOn: ["read"], label: "Approval", resolvedBy: "operator", result: PublicationApprovalSchema })
      .step("tail", providersOnlyContract, { dependsOn: ["approval"], replay: "checkpoint", bind: () => ({ name: "tail" }) })
      .build({
        schema: z.strictObject({ done: z.boolean() }),
        dependsOn: ["after", "tail"],
        derive: () => ({ done: true }),
      });
    return defineWorkflowDescriptor({ ...descriptorMeta(id, code), flow: fixtureFlow });
  }
  return { publicationDescriptor, publicationGateDescriptor };
}

function queuedRunFor(descriptor: AnyWorkflowDescriptor) {
  return {
    ...QUEUED_RUN,
    envelope: {
      ...QUEUED_RUN.envelope,
      workflow: descriptor.id,
      traceId: TraceIdSchema.parse(`${descriptor.code}-170000-2222`),
      contractFingerprint: descriptor.contractFingerprint,
      resolvedInstance: {},
    },
    input: {
      raw: { name: "Sampleworker, Casefixture" },
      parsed: {
        schemaHash: deriveSchemaHash(descriptor.canonicalInput, "output"),
        value: { name: "Sampleworker, Casefixture" },
        protectedBindings: [],
      },
      ingressSchemaHash: HASH_A,
    },
  };
}

async function wiringHarness(
  disposers: (() => void | Promise<void>)[],
  descriptor: AnyWorkflowDescriptor,
  stores: ReturnType<typeof defineTaskStoreRegistry>,
  seams?: Readonly<{ providers?: RunProviderWiring; artifacts?: ContentAddressedArtifactWriter }>,
) {
  const authority = await openAuthorityHarness();
  disposers.push(authority.dispose);
  const sessions = happySessionHarness();
  const emitter = recordingEmitter();
  const deps: RunExecutorDependencies = {
    lifecycle: testRunLifecycle(authority.database, authority.clock),
    descriptor,
    stores,
    authority: authority.database,
    sessions: await sessionManagerFor(sessions, authority.clock),
    emitter: emitter.emitter,
    clock: authority.clock,
    ids: sequentialIdFactory("e"),
    scheduler: new ManualScheduler(authority.clock, 0),
    taskDeadlineMs: 60_000,
    log: recordingLogger().log,
    ...(seams?.providers === undefined ? {} : { providers: seams.providers }),
    ...(seams?.artifacts === undefined ? {} : { artifacts: seams.artifacts }),
  };
  return { authority, emitter, deps };
}

function claim(authority: Pick<Awaited<ReturnType<typeof openAuthorityHarness>>, "database" | "clock" | "path">, descriptor: AnyWorkflowDescriptor, commandId = sequentialIdFactory("c").uuid()): {
  run: RunRecord;
  claim: { workerId: string; claimGeneration: number };
} {
  const { database, clock, path } = authority;
  const ports = testWorkerPorts(database, clock, { path, descriptor, poolIndex: 1 });
  const slot = database.authority.workerSlots.list(descriptor.id).find(candidate => candidate.poolIndex === 1);
  if (slot === undefined) throw new Error("fixture native worker slot absent");
  const claimed = ports.claimNext({ commandId, workflow: descriptor.id, workerId: slot.workerId });
  if (claimed.state !== "applied") throw new Error(`claim outcome was ${claimed.state}`);
  return { run: claimed.run, claim: { workerId: slot.workerId, claimGeneration: claimed.run.claimGeneration } };
}

export function createCapabilityWiringTestWorld() {
  const disposers: (() => void | Promise<void>)[] = [];

  const SIGNAL = new AbortController().signal;

  const SCENARIO = ScenarioIdSchema.parse("ocr/capability-wiring-happy");

  const FIXTURE_BYTES = new TextEncoder().encode("executor capability wiring fixture bytes");

  const PAYLOAD = {
    schemaHash: FingerprintSchema.parse(HASH_A),
    value: { page: "wiring-fixture" },
  };
  const inputs = fixtureInputs();
  const contracts = refusalContracts(SCENARIO, inputs);
  const wiredContract = wiredCapability(SCENARIO, inputs);
  const cleanup = async () => {
    for (const dispose of disposers.splice(0)) await dispose();
  };
  return { disposers, SIGNAL, SCENARIO, FIXTURE_BYTES, PAYLOAD, ...contracts, wiredContract, byteLength, fixtureDescriptor: fixtureDescriptor.bind(undefined, inputs),
    ...publicationFlows(inputs, contracts), queuedRunFor, wiringHarness: wiringHarness.bind(undefined, disposers), claim, cleanup };
}

export function createWiredCapabilityTask({ wiredContract, FIXTURE_BYTES, PAYLOAD, byteLength }: Pick<ReturnType<typeof createCapabilityWiringTestWorld>,
  "wiredContract" | "FIXTURE_BYTES" | "PAYLOAD" | "byteLength">, observed: () => { artifactSha?: string; artifactBytes?: number; providerState?: string }) {
  return defineTask(wiredContract, {
  sessions: [],
  async run({ ctx }) {
    const ref = await ctx.artifacts.put(FIXTURE_BYTES, { mediaType: "text/plain" });
    const bytes = await byteLength(await ctx.artifacts.open(ref));
    const response = await ctx.providers["geocode.census"].call(PAYLOAD);
    if (response.state !== "produced") {
      ctx.fail("provider-unavailable", `ocr.extract answered ${response.state}`);
    }
    observed().artifactSha = ref.sha256;
    observed().artifactBytes = bytes;
    observed().providerState = response.state;
    ctx.recordData([
      { direction: "read", field: "providerState", value: response.state },
      { direction: "read", field: "artifactSha", value: ref.sha256 },
      { direction: "read", field: "artifactBytes", value: bytes },
    ]);
    return { providerState: response.state, artifactSha: ref.sha256, artifactBytes: bytes };
  },
});
}
