import assert from "node:assert/strict";
import { afterAll, afterEach } from "vitest";
import type { RunRecord } from "../../../src/models/run/record.js";
import type { RunCheckpointRecord } from "../../../src/models/workflow/checkpoint.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { createProfileFixtureSet } from "../helpers/admission-fixture.js";
import { launchHarness as createLaunchHarness } from "./run-launch-fixtures.js";
import { buildWriteFixtureRegistry } from "./write-sequencer-fixtures.js";
import { WriteFixturePrepare, WriteFixtureCommit, WRITE_FIXTURE_NODE_ID } from "./write-sequencer-contracts.js";
import { writeFixtureMemoDescriptor } from "./write-sequencer-descriptors.js";
import { z } from "zod";
import { EidSchema } from "../../../src/rules/identity/ids.js";
import { defineCanonicalInput } from "../../../src/models/workflow/canonical-input.js";
import { defineTaskContract } from "../../../src/models/task/task-contract.js";
import { defineTaskStoreRegistry } from "../../../src/workflow-kit/task-registry.js";
import { flow } from "../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import type { RerunValueMappingSpec } from "../../../src/models/workflow/rerun-values.js";
import type { RerunValuesDependencies } from "../../../src/backend/runs/start/rerun-values.js";
import { sourceBoundHarness } from "./integration/source-bound-fixtures.js";
import { failSourceBoundReadCalls, sourceBoundReadContract as contract, sourceBoundReadDescriptor as original, sourceBoundReadStores } from "./source-bound-read-fixtures.js";

export const eidMapping = { nodeId: "read", fieldPath: "eid", label: "Employee ID", targetFieldPath: "eid" };
export function mappedReadDescriptor(mappings: readonly RerunValueMappingSpec[] | undefined = undefined,
  current: { version?: number; contractFingerprint?: string; canonicalInput?: typeof original.canonicalInput; stepKey?: string; nodeId?: "read" | "current-read"; gate?: boolean } = {}) {
  const nodeId = current.nodeId ?? "read";
  const readFlow = () => flow(contract.input).step(nodeId, contract, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => input });
  const graphWithGate = readFlow().gate("approval", { dependsOn: [nodeId], label: "Approval", statusKey: "needsReview",
    resolvedBy: "operator", result: z.strictObject({ approved: z.boolean() }) })
    .build({ schema: contract.output, dependsOn: [nodeId], derive: ({ outputs }) => outputs[nodeId] });
  const graphWithoutGate = readFlow().build({ schema: contract.output, dependsOn: [nodeId], derive: ({ outputs }) => outputs[nodeId] });
  const descriptor = { id: original.id, version: current.version ?? original.version, contractFingerprint: current.contractFingerprint ?? original.contractFingerprint,
    code: original.code, label: original.label, icon: original.icon, category: original.category,
    canonicalInput: current.canonicalInput ?? original.canonicalInput, inputSubject: "eid", surface: original.surface, enqueue: original.enqueue,
    actions: original.actions, surfaces: {}, details: [], identity: { matchKey: (input: { eid: string }) => input.eid },
    presentation: { title: (input: { eid: string }) => input.eid }, scenarios: ["source-read/happy"], rerunValues: mappings ?? [{ ...eidMapping, nodeId }],
    timeline: [{ key: current.stepKey ?? "read", label: "Read", nodes: current.gate ? [nodeId, "approval"] : [nodeId] }],
  } as const;
  return current.gate
    ? defineWorkflowDescriptor({ ...descriptor, flow: graphWithGate })
    : defineWorkflowDescriptor({ ...descriptor, flow: graphWithoutGate });
}
export async function rerunValuesHarness(profileFixture?: NonNullable<Parameters<typeof sourceBoundHarness>[3]>["profileFixture"]) {
  return await sourceBoundHarness(mappedReadDescriptor(), sourceBoundReadStores, undefined, { profileFixture });
}
export function rerunValuesDeps(h: Awaited<ReturnType<typeof sourceBoundHarness>>): RerunValuesDependencies {
  return { reader: h.lifecycle, database: h.database, descriptors: { resolve: () => h.descriptor } };
}

export async function valueShapeHarness(profileFixture?: NonNullable<Parameters<typeof sourceBoundHarness>[3]>["profileFixture"]) {
  const Input = z.strictObject({ eid: EidSchema, documentNumber: z.string().optional(), memo: z.string().optional() });
  const Output = z.strictObject({ eid: EidSchema, documentNumber: z.string().optional(), embedded: z.string(), missing: z.string().optional(), invalidEid: z.string() });
  const valueContract = defineTaskContract({ id: contract.id, title: "Read source values", effect: "read", input: Input, output: Output,
    errorCodes: ["provider-unavailable"], subject: { kind: "none", reason: "synthetic source value proof" },
    scenarios: contract.scenarios, freshness: { defaultMaxAgeMs: Number.POSITIVE_INFINITY, defaultOverride: "forbidden" },
    provenance: { default: "live" }, example: { eid: "10812345", embedded: "safe", invalidEid: "invalid" } });
  const descriptor = defineWorkflowDescriptor({ id: "source-values", version: 1, contractFingerprint: original.contractFingerprint,
    code: "sv", label: "Source values", icon: original.icon, category: original.category,
    canonicalInput: defineCanonicalInput(Input, Input, [{ eid: "10812345" }]), inputSubject: "eid",
    surface: original.surface, enqueue: original.enqueue, actions: original.actions, surfaces: {}, details: [],
    identity: { matchKey: (input) => input.eid }, presentation: { title: (input) => input.eid }, scenarios: ["source-values/happy"],
    rerunValues: [eidMapping, ...["documentNumber", "embedded", "missing", "invalidEid"].map((fieldPath) =>
      ({ nodeId: "read", fieldPath, label: fieldPath, targetFieldPath: fieldPath === "invalidEid" ? "eid" : "memo" }))],
    flow: flow(Input).step("read", valueContract, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => input })
      .step("later", valueContract, { dependsOn: ["read"], replay: "checkpoint", bind: ({ input }) => input })
      .build({ schema: Output, dependsOn: ["read"], derive: ({ outputs }) => outputs.read }),
  });

  return await sourceBoundHarness(descriptor, () => defineTaskStoreRegistry([], { scenarioIds: [], tasks: [] }), undefined, { profileFixture });
}

export async function mappedTransactionHarness() {
  const prior = writeFixtureMemoDescriptor;
  const Input = z.strictObject({ eid: EidSchema, memo: z.string().optional() });
  const descriptor = defineWorkflowDescriptor({ id: prior.id, version: prior.version, contractFingerprint: prior.contractFingerprint,
    code: prior.code, label: prior.label, icon: prior.icon, category: prior.category,
    canonicalInput: defineCanonicalInput(Input, Input, [{ eid: "10812345" }]), inputSubject: "eid", surface: prior.surface,
    enqueue: prior.enqueue, actions: prior.actions, surfaces: {}, details: [],
    identity: { matchKey: (input) => `eid:${input.eid}` }, presentation: { title: (input) => input.eid }, scenarios: ["write-fixture/happy"],
    rerunValues: [{ nodeId: WRITE_FIXTURE_NODE_ID, fieldPath: "output.value.transactionId", label: "Transaction", targetFieldPath: "memo" }],
    flow: flow(Input).transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: [],
      prepare: { uses: WriteFixturePrepare, bind: ({ input }) => ({ eid: input.eid }) },
      commit: { uses: WriteFixtureCommit, bind: ({ input }) => ({ eid: input.eid }) },
      dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000,
    }).build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }),
  });
  return await sourceBoundHarness(descriptor);
}

export function mappedReadWithFinishDescriptor(...args: Parameters<typeof mappedReadDescriptor>) {
  const base = mappedReadDescriptor(...args), options = args[1], nodeId = options?.nodeId ?? "read";
  const read = () => flow(contract.input).step(nodeId, contract,
    { dependsOn: [], replay: "checkpoint", bind: ({ input }) => input });
  const tail = read().step("finish", contract, { dependsOn: [nodeId], replay: "checkpoint", bind: ({ input }) => input })
    .build({ schema: contract.output, dependsOn: [nodeId], derive: ({ outputs }) => outputs[nodeId] });
  const gated = read().gate("approval", { dependsOn: [nodeId], label: "Approval", resolvedBy: "operator", result: z.strictObject({ approved: z.boolean() }) })
    .step("finish", contract, { dependsOn: [nodeId], replay: "checkpoint", bind: ({ input }) => input })
    .build({ schema: contract.output, dependsOn: [nodeId], derive: ({ outputs }) => outputs[nodeId] });
  const metadata = { id: base.id, version: base.version, contractFingerprint: base.contractFingerprint,
    code: base.code, label: base.label, icon: base.icon, category: base.category, canonicalInput: base.canonicalInput, inputSubject: "eid",
    surface: base.surface, enqueue: base.enqueue, actions: base.actions, surfaces: {}, details: [], scenarios: ["source-read/happy"],
    identity: { matchKey: (input: z.output<typeof contract.input>) => input.eid }, presentation: { title: (input: z.output<typeof contract.input>) => input.eid }, rerunValues: args[0] ?? [{ nodeId, fieldPath: "eid", label: "Employee ID", targetFieldPath: "eid" }],
    timeline: [{ key: options?.stepKey ?? "read", label: "Read", nodes: options?.gate ? [nodeId, "approval"] : [nodeId] }, { key: "finish", label: "Finish", nodes: ["finish"] }],
  } as const;
  return options?.gate ? defineWorkflowDescriptor({ ...metadata, flow: gated }) : defineWorkflowDescriptor({ ...metadata, flow: tail });
}

export function transactionDescriptor(attribution = false, dependency = false) {
  const base = writeFixtureMemoDescriptor;
  const metadata = { id: base.id, version: base.version, contractFingerprint: base.contractFingerprint,
    code: base.code, label: base.label, icon: base.icon, category: base.category, canonicalInput: defineCanonicalInput(contract.input, contract.input, [{ eid: "10812345" }]), inputSubject: "eid",
    surface: base.surface, enqueue: base.enqueue, actions: base.actions, surfaces: {}, details: [], scenarios: ["write-fixture/happy"],
    identity: { matchKey: (input: z.output<typeof contract.input>) => `eid:${input.eid}` }, presentation: { title: (input: z.output<typeof contract.input>) => input.eid },
    ...(attribution ? { rerunValues: [{ nodeId: WRITE_FIXTURE_NODE_ID, fieldPath: "output.value.transactionId", label: "Transaction", targetFieldPath: "memo" }] } : {}),
  } as const;
  const graph = flow(contract.input).transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: [],
      prepare: { uses: WriteFixturePrepare, bind: ({ input }) => ({ eid: input.eid }) }, commit: { uses: WriteFixtureCommit, bind: ({ input }) => ({ eid: input.eid }) },
      dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 })
      .step("finish", contract, { dependsOn: [WRITE_FIXTURE_NODE_ID], replay: "checkpoint", bind: ({ input }) => input })
      .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output });
  const dependent = flow(contract.input).step("read", contract, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => input })
    .transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: ["read"], prepare: { uses: WriteFixturePrepare, bind: ({ input }) => ({ eid: input.eid }) },
      commit: { uses: WriteFixtureCommit, bind: ({ input }) => ({ eid: input.eid }) }, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 })
    .step("finish", contract, { dependsOn: [WRITE_FIXTURE_NODE_ID], replay: "checkpoint", bind: ({ input }) => input })
    .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output });
  return dependency ? defineWorkflowDescriptor({ ...metadata, flow: dependent }) : defineWorkflowDescriptor({ ...metadata, flow: graph });
}

type RerunFixtureScope = {
  profiles: ReturnType<typeof createProfileFixtureSet>;
  disposers: (() => void | Promise<void>)[];
};

type LaunchArgs = Parameters<typeof createLaunchHarness>;
function launchWithProfile(profiles: RerunFixtureScope["profiles"], { enqueue, initializeRuntime,
  selection }: { enqueue?: LaunchArgs[0]; initializeRuntime?: LaunchArgs[1]; selection?: LaunchArgs[2] } = {}) {
  return createLaunchHarness(enqueue, initializeRuntime, selection, { profileFixture: profiles.create });
}

async function startHarness({ profiles, disposers }: RerunFixtureScope, writes = false, attribution = false, dependency = false) {
  const h = await sourceBoundHarness(writes ? transactionDescriptor(attribution, dependency) : mappedReadWithFinishDescriptor(), world => {
    const reads = sourceBoundReadStores(world, writes && !dependency ? 1 : 2), writeStores = buildWriteFixtureRegistry(world);
    return defineTaskStoreRegistry([...reads.stores, ...writeStores.stores], { scenarioIds: [...reads.corpus.scenarioIds, ...writeStores.corpus.scenarioIds],
      tasks: [...reads.corpus.tasks, ...writeStores.corpus.tasks] });
  }, undefined, { profileFixture: profiles.create });
  disposers.push(h.dispose);
  return h;
}

export function createRerunValuesTestFixtures() {
  const scope: RerunFixtureScope = { profiles: createProfileFixtureSet(), disposers: [] };
  afterEach(async () => { for (const dispose of scope.disposers.splice(0)) await dispose(); });
  afterAll(() => scope.profiles.close());
  return { ...scope, launchHarness: launchWithProfile.bind(undefined, scope.profiles), harness: startHarness.bind(undefined, scope) };
}

type Harness = Awaited<ReturnType<typeof sourceBoundHarness>>;
export async function failed(h: Harness) { const queued = h.start(h.proposal()); assert.equal((await h.execute(queued)).state, "failed");
  const run = h.fresh(queued); assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  const failureId = run.lifecycle.failureId;
  assert.ok(h.database.authority.failures.listByRun(run.envelope.runId).some(row => row.failureId === failureId)); return run; }
export async function failedLaunch(h: Awaited<ReturnType<typeof createLaunchHarness>>, call = 2, dryRun = false) {
  failSourceBoundReadCalls(h.world, [call]); const queued = h.start(h.proposal(undefined, undefined, dryRun)); assert.equal((await h.execute(queued)).state, "failed");
  const source = h.fresh(queued); assert.equal(h.database.authority.failures.listByRun(source.envelope.runId)[0]?.nodeId, "check"); return source;
}
export function request(run: RunRecord) { return { runId: run.envelope.runId, expectedVersion: run.version }; }

export function snapshot(h: Harness, run: RunRecord) {
  return canonicalJsonStringify({ generation: h.database.getMeta().authorityGeneration,
    runs: h.database.authority.runs.listByWorkflow(h.descriptor.id),
    checkpoints: h.database.authority.runCheckpoints.listByItem(h.descriptor.id, run.envelope.itemId),
    gates: h.database.authority.gateResults.listByRun(run.envelope.runId),
    writes: h.database.authority.writeIntents.listByRun(run.envelope.runId),
    lifecycleIds: h.lifecycleIds.minted(), planIds: h.planIds.minted(), queueRoots: h.queueRoots });
}
export function checkpointsDeps(h: Harness, rows: readonly RunCheckpointRecord[]) {
  const deps = rerunValuesDeps(h);
  return { ...deps, database: { withAuthorityReadSnapshot: h.database.withAuthorityReadSnapshot.bind(h.database),
    authority: { ...h.database.authority, runCheckpoints: { ...h.database.authority.runCheckpoints, listByItem: () => rows } } } };
}
export function firstCheckpoint(h: Harness, run: RunRecord) { const cp = h.database.authority.runCheckpoints.listByItem(h.descriptor.id, run.envelope.itemId)[0]; assert.ok(cp); return cp; }
