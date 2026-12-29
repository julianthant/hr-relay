import { OnboardingReadWritePlan } from "../../../../src/models/workflows/onboarding/read-write-plan.js";
import { matchHireSubject } from "../../../../src/rules/onboarding/match-hire-subject.js";
import { currentBuildId } from "../../../../src/backend/runtime/build-id.js";
import { OnboardingReadI9ProfilePlan } from "../../../../src/models/workflows/onboarding/read-i9-profile-plan.js";
import { OnboardingReadI9Lookup } from "../../../../src/models/workflows/onboarding/read-i9-lookup.js";
import { UcpathReadHireFindings } from "../../../../src/models/systems/ucpath/read-hire-findings.js";
import { OnboardingReadHirePlan } from "../../../../src/models/workflows/onboarding/read-hire-plan.js";
import { UcpathStageHire } from "../../../../src/models/systems/ucpath/stage-hire.js";
import { UcpathCreateHire } from "../../../../src/models/systems/ucpath/create-hire.js";
import { SearchPersonMatchOutputSchema } from "../../../../src/models/systems/ucpath/search-person-match.js";
import { UCPATH_HIRE_SUBJECT, UcpathHireQuerySchema, ucpathHireSearchDigest } from "../../../../src/models/ui/ucpath-hire.js";
import { deterministicHireOperations } from "../../../../src/backend/systems/ucpath/driver/hire-fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { I9RecordIdsSchema } from "../../../../src/models/systems/i9/read-section2-signer.js";
import { I9ProfileTargetSchema, I9_PROFILE_EXAMPLE } from "../../../../src/models/ui/i9-creation.js";
import { I9CreateProfile } from "../../../../src/models/systems/i9/create-profile.js";
import { I9StageProfile } from "../../../../src/models/systems/i9/stage-profile.js";
import { I9CreateRemoteRecord } from "../../../../src/models/systems/i9/create-remote-record.js";
import { I9StageRemoteRecord } from "../../../../src/models/systems/i9/stage-remote-record.js";
import { DRY_RUN_I9_PROFILE_ID } from "../../../../src/models/workflow/dry-run.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { defineWorkflowStore } from "../../../../src/workflow-kit/task-registry.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { defineWorkflowDescriptor, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { createDeterministicI9Driver } from "../../../../src/backend/systems/i9/driver/fake.js";
import { registryForTaskStores } from "../../../../src/backend/app/registries/task-store-loaders.js";
import { I9CreateRemoteRecord as syntheticRemote } from "../../fixtures/onboarding-remote.js";
import { syntheticI9Store } from "../../fixtures/onboarding-module.js";
import { TASK_STORES } from "../../../../src/backend/app/registries/task-registry.js";
import { runWorkerLoop } from "../../../../src/backend/runtime/workers/worker-loop.js";
import { createWriteSequencer, type WriteSequencerRepositories } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { HireEmployeeSchema } from "../../../../src/models/people/hire-employee.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { EidSchema, NodeIdSchema, WorkerIdSchema, WorkflowIdSchema, taskId } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../../fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { WRITE_FIXTURE_FINGERPRINT, WRITE_FIXTURE_NOW } from "../../fixtures/write-sequencer-contracts.js";
import { testRunLifecycle, testWorkerPorts } from "../../fixtures/run-lifecycle-fixtures.js";
import { createBoundProfileFixture } from "../admission-fixture.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";
import { duoCeremonyGatesOver } from "../duo-ceremony-fixtures.js";
import { ManualScheduler, recordingLogger, recordingTimelineEmitter, sessionFactoryHarness } from "../phase1f-executor-harness.js";

const Input = I9ProfileTargetSchema.safeExtend({ startDate: I9StageRemoteRecord.input.shape.startDate,
  existingProfileId: I9RecordIdsSchema.shape.profileId.optional(), concurrentEmplId: EidSchema.optional(),
  hirePosition: HireEmployeeSchema.shape.positionNumber.optional(), reviewedTransactionIds: UcpathHireQuerySchema.shape.reviewedTransactionIds });
const example = Input.parse({ ...I9_PROFILE_EXAMPLE, startDate: "09/11/2026" });
const canonicalInput = defineCanonicalInput(Input, Input, [example]);
function profileTarget(input: typeof example) {
  const { startDate: _date, existingProfileId: _id, concurrentEmplId: _emplId, hirePosition: _position, reviewedTransactionIds: _reviewed, ...target } = input;
  return target;
}
const descriptorBase = {
  id: "i9-write-proof", code: "iwp", version: 1, contractFingerprint: WRITE_FIXTURE_FINGERPRINT,
  label: "I-9 write proof", icon: "ShieldCheck", category: "onboarding", canonicalInput, inputSubject: "email",
  surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [],
  identity: { matchKey: (input: typeof example) => input.email }, presentation: { title: (input: typeof example) => input.email }, scenarios: ["onboarding/write-transactions"],
} as const;
const i9Flow = (remote = I9CreateRemoteRecord) => flow(Input).branch("profile-route", {
    dependsOn: [], cases: { create: ["profile-create", "remote-create"], existing: ["skip-profile"] }, choose: () => "create",
  }).transaction("profile-create", {
    dependsOn: [], prepare: { uses: I9StageProfile, bind: ({ input }) => profileTarget(input) },
    commit: { uses: I9CreateProfile, bind: ({ input }) => profileTarget(input) },
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 120_000,
  }).transaction("remote-create", {
    dependsOn: ["profile-create"],
    prepare: { uses: I9StageRemoteRecord, bind: ({ input, outputs }) => ({ ...profileTarget(input), startDate: input.startDate,
      profileId: outputs["profile-create"].output.receipt.profileId }) },
    commit: { uses: remote, bind: ({ input, outputs }) => ({ ...profileTarget(input), startDate: input.startDate,
      profileId: outputs["profile-create"].output.receipt.profileId }) },
    previewBind: ({ input, dryRun }) => {
      const source = dryRun?.transactions.find(step => step.nodeId === "profile-create");
      if (source === undefined) return undefined;
      if (source.preview.outcome.state === "would-prepare") {
        const target = { ...profileTarget(input), startDate: input.startDate, profileId: DRY_RUN_I9_PROFILE_ID };
        return { prepare: target, commit: target, samples: [{ label: "dry-run sample", sourceNodeId: NodeIdSchema.parse("profile-create"),
          field: "I-9 profile ID", value: DRY_RUN_I9_PROFILE_ID }] };
      }
      const probe = source.preview.probe;
      if (probe.state !== "present" && probe.state !== "durable-intent") return undefined;
      const output = I9CreateProfile.output.parse(probe.output.value);
      const target = { ...profileTarget(input), startDate: input.startDate, profileId: output.receipt.profileId };
      return { prepare: target, commit: target, samples: [] };
    },
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 120_000,
  }).step("skip-profile", OnboardingReadI9ProfilePlan, {
    dependsOn: [], replay: "always-rerun",
    bind: () => ({ plan: OnboardingReadHirePlan.example, lookup: { state: "not-required", subjectState: "existing-person" } }),
  });
const profileOnlyDescriptor = defineWorkflowDescriptor({ ...descriptorBase, id: "i9-profile-write-proof", code: "ipwp",
  flow: flow(Input).transaction("profile-create", {
    dependsOn: [], prepare: { uses: I9StageProfile, bind: ({ input }) => profileTarget(input) },
    commit: { uses: I9CreateProfile, bind: ({ input }) => profileTarget(input) },
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 120_000,
  }).build({ schema: I9CreateProfile.output, dependsOn: ["profile-create"], derive: ({ outputs }) => outputs["profile-create"].output }),
});
export const i9WriteDescriptor = defineWorkflowDescriptor({ ...descriptorBase,
  flow: i9Flow().build({ schema: I9CreateRemoteRecord.output, dependsOn: ["remote-create"], derive: ({ outputs }) => outputs["remote-create"].output }),
});
const hireTarget = (input: typeof example, profileId: string) => {
  const { expectedName, ...person } = profileTarget(input);
  return { ...input.concurrentEmplId === undefined ? { mode: "new-hire" as const, emplId: null, profileId }
    : { mode: "rehire" as const, emplId: input.concurrentEmplId, profileId: null },
    ...input.reviewedTransactionIds === undefined ? {} : { reviewedTransactionIds: input.reviewedTransactionIds },
    employee: { ...OnboardingReadHirePlan.example.employee, ...person, effectiveDate: input.startDate,
      ...input.hirePosition === undefined ? {} : { positionNumber: input.hirePosition } }, expectedName, comments: "Synthetic onboarding hire" };
};
const combinedWriteDescriptor = (remote = I9CreateRemoteRecord) => defineWorkflowDescriptor({ ...descriptorBase, id: "onboarding-write-proof", code: "owp",
  flow: i9Flow(remote).transaction("hire-create", {
    dependsOn: ["remote-create"], prepare: { uses: UcpathStageHire, bind: ({ input, outputs }) => hireTarget(input, outputs["remote-create"].output.receipt.profileId) },
    commit: { uses: UcpathCreateHire, bind: ({ input, outputs }) => hireTarget(input, outputs["remote-create"].output.receipt.profileId) },
    previewBind: ({ input, dryRun }) => {
      const prior = dryRun?.transactions.find(step => step.nodeId === "remote-create");
      if (prior?.preview.outcome.state !== "would-prepare") {
        const probe = prior?.preview.probe;
        if (probe?.state !== "present" && probe?.state !== "durable-intent") return undefined;
        const target = hireTarget(input, I9CreateRemoteRecord.output.parse(probe.output.value).receipt.profileId);
        return { prepare: target, commit: target, samples: [] };
      }
      const target = hireTarget(input, DRY_RUN_I9_PROFILE_ID);
      return { prepare: target, commit: target, samples: [{ label: "dry-run sample", sourceNodeId: NodeIdSchema.parse("remote-create"),
        field: "Tracker Profile ID", value: DRY_RUN_I9_PROFILE_ID }] };
    },
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 120_000,
  }).build({ schema: UcpathCreateHire.output, dependsOn: ["hire-create"], derive: ({ outputs }) => outputs["hire-create"].output }),
});

function hirePlanInput(input: typeof example) {
  const { employee, mode, emplId } = hireTarget(input, "900001");
  const person = { emplId, name: input.expectedName };
  const match = SearchPersonMatchOutputSchema.parse({ hits: emplId === null ? [] : [person],
    confirmed: emplId === null ? [] : [person], dropped: [] });
  const subject = matchHireSubject({ mode, firstName: employee.firstName, lastName: employee.lastName,
    ssnSearched: employee.ssn !== null, match });
  return OnboardingReadWritePlan.input.parse({ mode, plan: { ...OnboardingReadHirePlan.example, employee,
      roster: { ...OnboardingReadHirePlan.example.roster, rowKey: { email: employee.email } } },
    subject, match, lookup: emplId === null ? OnboardingReadI9Lookup.example : { state: "not-required", subjectState: subject.state },
    findings: { ...UcpathReadHireFindings.example, queryDigest: ucpathHireSearchDigest(employee) },
    approval: { ...emplId === null ? { decision: "new-hire", ruledOut: [] } : { decision: "existing-person", emplId, confirmedBy: "person-org" },
      ...input.reviewedTransactionIds === undefined ? {} : { transactionIds: input.reviewedTransactionIds } },
  });
}
const { __sealed: _hirePlanSeal, ...hirePlanDefinition } = OnboardingReadWritePlan;
const hireInput = defineTaskContract({ ...hirePlanDefinition,
  id: taskId("workflow:ucpath-hire-proof/read-input"), title: "Read synthetic hire inputs",
  output: OnboardingReadWritePlan.input, provenance: { default: "live" }, example: hirePlanInput(example),
});
const hireInputStore = defineWorkflowStore("ucpath-hire-proof", { readInput: defineTask(hireInput, {
  sessions: [], async run({ input, ctx }) {
    ctx.recordData(Object.entries(input).flatMap(([field, value]) => value === undefined ? [] : [{ direction: "read" as const, field, value }]));
    return input;
  },
}) });
const hireOnlyDescriptor = defineWorkflowDescriptor({ ...descriptorBase, id: "ucpath-hire-proof", code: "uhp",
  flow: flow(Input).step("hire-input", hireInput, {
    dependsOn: [], replay: "always-rerun", bind: ({ input }) => hirePlanInput(input),
  }).step("write-plan", OnboardingReadWritePlan, {
    dependsOn: ["hire-input"], replay: "always-rerun", bind: ({ outputs }) => outputs["hire-input"],
  }).transaction("hire-create", {
    dependsOn: ["write-plan"],
    prepare: { uses: UcpathStageHire, bind: ({ input, outputs }) => ({ ...outputs["write-plan"].hire,
      comments: outputs["write-plan"].comments, profileId: input.concurrentEmplId === undefined ? "900001" : null }) },
    commit: { uses: UcpathCreateHire, bind: ({ input, outputs }) => ({ ...outputs["write-plan"].hire,
      comments: outputs["write-plan"].comments, profileId: input.concurrentEmplId === undefined ? "900001" : null }) },
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 120_000,
  }).build({ schema: UcpathCreateHire.output, dependsOn: ["hire-create"], derive: ({ outputs }) => outputs["hire-create"].output }),
});

const remoteWriteDescriptor = (remote = I9CreateRemoteRecord) => defineWorkflowDescriptor({
  ...descriptorBase, id: "i9-remote-write-proof", code: "irwp",
  flow: flow(Input).transaction("remote-create", {
    dependsOn: [],
    prepare: { uses: I9StageRemoteRecord, bind: ({ input }) => ({ ...profileTarget(input), startDate: input.startDate,
      profileId: I9RecordIdsSchema.shape.profileId.parse(input.existingProfileId) }) },
    commit: { uses: remote, bind: ({ input }) => ({ ...profileTarget(input), startDate: input.startDate,
      profileId: I9RecordIdsSchema.shape.profileId.parse(input.existingProfileId) }) },
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 120_000,
  }).build({ schema: I9CreateRemoteRecord.output, dependsOn: ["remote-create"], derive: ({ outputs }) => outputs["remote-create"].output }),
});

const combinedDescriptor = combinedWriteDescriptor();
const remoteOnlyDescriptor = remoteWriteDescriptor();
const syntheticWriteDescriptor = defineWorkflowDescriptor({ ...descriptorBase,
  flow: i9Flow(syntheticRemote).build({ schema: syntheticRemote.output, dependsOn: ["remote-create"], derive: ({ outputs }) => outputs["remote-create"].output }),
});
const syntheticCombinedDescriptor = combinedWriteDescriptor(syntheticRemote);
const syntheticRemoteDescriptor = remoteWriteDescriptor(syntheticRemote);
const syntheticStores = registryForTaskStores(TASK_STORES.map(store => store.namespace === "i9" ? syntheticI9Store : store));
const productionWrites = { stores: registryForTaskStores([...TASK_STORES, hireInputStore]),
  remote: remoteOnlyDescriptor, i9: i9WriteDescriptor, combined: combinedDescriptor };
const syntheticWrites = { stores: syntheticStores, remote: syntheticRemoteDescriptor, i9: syntheticWriteDescriptor, combined: syntheticCombinedDescriptor };

function queuedRun({ descriptor, runId, itemId, attempt, dryRun, input, now, withUcpath }: Readonly<{
  descriptor: Pick<AnyWorkflowDescriptor, "id" | "version" | "contractFingerprint">; runId: string; itemId: string; attempt: number;
  dryRun: boolean; input: typeof example; now: string; withUcpath: boolean;
}>) {
  return RunRecordSchema.parse({ envelope: { runId, itemId, workflow: descriptor.id, traceId: `iwp-120000-${runId.slice(0, 4)}`,
    descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint, buildId: currentBuildId(),
    resolvedInstance: { i9: "prod", ...(withUcpath ? { ucpath: "prod" } : {}) }, configFingerprint: CONFIG_SNAPSHOT.fingerprint, configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId,
    shape: "single", priority: "bulk", dryRun, attempt, enqueuedAt: now },
  input: { raw: input, parsed: { schemaHash: deriveSchemaHash(canonicalInput, "output"), value: input, protectedBindings: [] },
    ingressSchemaHash: deriveSchemaHash(Input, "input") }, lifecycle: { state: "queued" }, claimGeneration: 0,
  version: 1, createdAt: now, updatedAt: now });
}

type DriverOptions = Partial<Parameters<typeof createDeterministicI9Driver>[0]>;
type HireOptions = Omit<Parameters<typeof deterministicHireOperations>[0], "now">;

function onboardingSessions(options: DriverOptions, hireOptions?: HireOptions) {
  const driver = createDeterministicI9Driver({ lookup: { i9Status: "not-found", signerName: "" }, now: WRITE_FIXTURE_NOW, ...options });
  const hire = deterministicHireOperations({ now: WRITE_FIXTURE_NOW, ...hireOptions });
  const baseUcpath = createDeterministicUcpathPersonOrgDriver();
  const ucpath = { ...baseUcpath, ...hire, read: async (id: Parameters<typeof baseUcpath.read>[0]) =>
    id === UCPATH_HIRE_SUBJECT ? hire.readHireSubject() : baseUcpath.read(id) };
  const sessions = sessionFactoryHarness({ i9: () => driver, ucpath: () => ucpath });
  return { driver, hire, sessions };
}

async function onboardingStore(disposers: (() => Promise<void>)[]) {
  const profile = await createBoundProfileFixture();
  const clock = manualClock(new Date(WRITE_FIXTURE_NOW));
  const database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 250, migrationOwner: "i9-write-proof" }, { clock });
  disposers.push(async () => {
    database.close();
    await profile.close();
  });
  database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  return { profile, clock, database };
}

export function createOnboardingWriteWorld({ hireOnly = false, profileOnly = false, syntheticRemote = false }:
  { hireOnly?: boolean; profileOnly?: boolean; syntheticRemote?: boolean } = {}) {
  const { stores, remote: remoteDescriptor, i9: i9Descriptor, combined } = syntheticRemote ? syntheticWrites : productionWrites;
  const disposers: (() => Promise<void>)[] = [];
  async function harness(options: DriverOptions = {}, hireOptions?: HireOptions,
    flushDiagnostics: () => Promise<void> = () => Promise.resolve(),
    checkpointReads?: Pick<WriteSequencerRepositories["runCheckpoints"], "listByRunNodeAttempt">) {
    const { profile, clock, database } = await onboardingStore(disposers);
    const { driver, hire, sessions } = onboardingSessions(options, hireOptions);
    const scheduler = new ManualScheduler(clock), ids = sequentialIdFactory("c"), logger = recordingLogger();
    const { log } = logger;
    const emitter = recordingTimelineEmitter(database, clock);
    const captures: string[] = [];
    async function run(dryRun = false, input = example, itemId: string = randomUUID(), poolIndex = 1) {
      const descriptor = profileOnly ? profileOnlyDescriptor : input.existingProfileId !== undefined ? remoteDescriptor
        : hireOptions === undefined ? i9Descriptor : hireOnly ? hireOnlyDescriptor : combined;
      const runId = randomUUID(), now = clock.now().toISOString();
      const attempt = database.authority.runs.nextItemAttempt({ workflow: descriptor.id, itemId });
      const ports = testWorkerPorts(database, clock, { path: profile.path, descriptor, poolIndex });
      const worker = database.authority.workerSlots.list(descriptor.id).find(row => row.poolIndex === poolIndex);
      assert.ok(worker);
      const record = queuedRun({ descriptor, runId, itemId, attempt, dryRun, input, now, withUcpath: hireOptions !== undefined });
      assert.equal(database.authority.runs.enqueue(record).state, "inserted");
      await runWorkerLoop({ ...ports, workflowId: WorkflowIdSchema.parse(descriptor.id), workerId: WorkerIdSchema.parse(worker.workerId),
        descriptor, stores, authority: database, sessionFactory: sessions.factory,
        browserScreenshotCapture: { capture: async context => {
          assert.equal(context.screenshot.state, "available");
          if (context.trigger.kind === "task-point") captures.push(`${context.trigger.nodeId}:${context.trigger.boundary}`);
        } }, emitter: emitter.emitter, clock, ids, scheduler, taskDeadlineMs: 60_000, sessionAcquireMs: 20_000,
        duoCeremony: duoCeremonyGatesOver(database, clock, scheduler), heartbeatIntervalMs: 600_000, idleRepollMs: 1_000,
        log, stopSignal: new AbortController().signal, exitWhenIdle: true,
        writeSequencerFor: manager => createWriteSequencer({ lifecycle: testRunLifecycle(database, clock), stores,
          authority: checkpointReads === undefined ? database : {
            authority: { ...database.authority, runCheckpoints: { ...database.authority.runCheckpoints, ...checkpointReads } },
            withAuthorityTransaction: work => database.withAuthorityTransaction(work), writes: database.writes, runLifecycle: database.runLifecycle,
          },
          sessions: manager, emitter: emitter.emitter, clock, ids, scheduler, taskDeadlineMs: 60_000,
          operator: "local-operator", log, flushDiagnostics }),
      });
      const current = database.authority.runs.get(runId);
      assert.ok(current);
      return current;
    }
    return { database, clock, driver, hire, captures, run, example, logs: logger.entries, spans: emitter.events,
      path: profile.path, profile, descriptor: profileOnly ? profileOnlyDescriptor : hireOnly ? hireOnlyDescriptor : combined };
  }
  return { harness, cleanup: async () => {
    for (const dispose of disposers.splice(0).reverse()) await dispose();
  } };
}
