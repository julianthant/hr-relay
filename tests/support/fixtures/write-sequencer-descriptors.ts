import { currentBuildId } from "../../../src/backend/runtime/build-id.js";
import { eligibilityRead, sourceBoundReadContract } from "./source-bound-read-fixtures.js";
import { z } from "zod";
import { flow } from "../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor, descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { EidSchema, FingerprintSchema, WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { defineCanonicalInput } from "../../../src/models/workflow/canonical-input.js";
import { defineTaskContract } from "../../../src/models/task/task-contract.js";
import type { RuntimeFlowNode } from "../../../src/models/workflow/graph.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { CONFIG_SNAPSHOT } from "./phase1c-contract-fixtures.js";
import {
  WRITE_FIXTURE_EID, WRITE_FIXTURE_WORKFLOW_ID, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_RUN_ID,
  WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_FINGERPRINT, WriteFixtureProbe, WriteFixturePrepare, WriteFixtureCommit, WriteFixtureSaveCommit, WRITE_FIXTURE_NOW,
} from "./write-sequencer-contracts.js";
export const WriteFixtureInput = z.strictObject({ eid: EidSchema });
export const WriteFixtureCanonicalInput = defineCanonicalInput(WriteFixtureInput, z.strictObject({ eid: EidSchema }), [{ eid: WRITE_FIXTURE_EID }]);
interface FixtureDescriptorOptions {
  readonly contractFingerprint?: string;
  readonly version?: number;
  readonly memo?: boolean;
  readonly documentNumber?: boolean;
  readonly omittable?: boolean;
  readonly enqueue?: "reject-active" | "allow-parallel";
  readonly commitEid?: string;
  readonly dryRun?: "stop-after-prepare" | "unsupported";
  readonly traversal?: boolean;
}
function oneTimeCommit(unprovable: boolean, live = true) {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = WriteFixtureCommit;
  return defineTaskContract({ id, title, effect, ...(live ? { launch: { state: "live" as const } } : {}), input, output, errorCodes, subject, scenarios, example,
    writeSafety: { ...writeSafety, idempotency: { ...writeSafety.idempotency, repeat: "forbidden",
      recoveryAbsence: unprovable ? { kind: "unprovable", reason: "An empty form cannot prove that Save failed." } : writeSafety.idempotency.recoveryAbsence } } });
}
function buildDescriptor(
  commitVariant: "receipt" | "save-verify" | ReturnType<typeof oneTimeCommit>,
  options: FixtureDescriptorOptions = {},
): AnyWorkflowDescriptor {
  const commitContract = commitVariant === "receipt" ? WriteFixtureCommit : commitVariant === "save-verify"
    ? WriteFixtureSaveCommit : commitVariant;
  const commitEid = options.commitEid;
  const fixtureInput = options.documentNumber === true ? WriteFixtureInput.extend({ documentNumber: z.string().optional() })
    : options.memo === true ? WriteFixtureInput.extend({ memo: z.string().optional() }) : WriteFixtureInput;
  const canonicalInput = options.documentNumber === true
    ? defineCanonicalInput(fixtureInput, z.strictObject({ eid: EidSchema, documentNumber: z.string().optional() }), [{ eid: WRITE_FIXTURE_EID }])
    : options.memo === true ? defineCanonicalInput(fixtureInput, z.strictObject({ eid: EidSchema, memo: z.string().optional() }), [{ eid: WRITE_FIXTURE_EID }]) : WriteFixtureCanonicalInput;
  const fixtureGraph = flow(fixtureInput)
    .transaction(WRITE_FIXTURE_NODE_ID, {
      dependsOn: [],
      prepare: { uses: WriteFixturePrepare, bind: ({ input }) => ({ eid: input.eid }) },
      commit: {
        uses: commitContract,
        bind: ({ input }) => ({ eid: EidSchema.parse(commitEid === undefined ? input.eid : commitEid) }),
      },
      dryRun: options.dryRun ?? "stop-after-prepare",
      probePolicy: "always",
      probeToFenceMaxMs: 30_000,
    });
  const omittedFlow = () => fixtureGraph.step("read", sourceBoundReadContract, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => ({ eid: input.eid }) })
    .build({ schema: z.strictObject({ eid: EidSchema }), dependsOn: [], derive: ({ input }) => ({ eid: input.eid }) });
  const traversalFlow = () => fixtureGraph.transaction("second-write", {
    dependsOn: [WRITE_FIXTURE_NODE_ID], prepare: { uses: WriteFixturePrepare, bind: ({ input }) => ({ eid: input.eid }) },
    commit: { uses: commitContract, bind: ({ input }) => ({ eid: input.eid }) },
    previewBind: ({ input }) => ({ prepare: { eid: input.eid }, commit: { eid: input.eid }, samples: [] }),
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000,
  }).gate("not-required", { dependsOn: [], label: "Not required", resolvedBy: "operator",
    result: z.strictObject({ approved: z.boolean() }),
    when: { kind: "not-equals", of: { from: "input", path: "eid" }, value: WRITE_FIXTURE_EID },
  }).step("after-write", WriteFixtureProbe, { dependsOn: ["second-write"], replay: "always-rerun",
    bind: ({ input }) => ({ eid: input.eid }) }).build({ schema: z.strictObject({ transactionId: z.string().min(1) }),
      dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => ({ transactionId: outputs[WRITE_FIXTURE_NODE_ID].output.transactionId }) });
  const fixtureFlow = () => fixtureGraph.build({
    schema: z.strictObject({ transactionId: z.string().min(1) }), dependsOn: [WRITE_FIXTURE_NODE_ID],
    derive: ({ outputs }) => ({ transactionId: outputs[WRITE_FIXTURE_NODE_ID].output.transactionId }),
  });
  const definition = descriptorMetadata(options, canonicalInput);
  return options.omittable === true ? defineWorkflowDescriptor({ ...definition, flow: omittedFlow() })
    : options.traversal === true ? defineWorkflowDescriptor({ ...definition, flow: traversalFlow() })
    : defineWorkflowDescriptor({ ...definition, flow: fixtureFlow() });
}
export function descriptorMetadata<Input>(options: FixtureDescriptorOptions, canonicalInput: Input) {
  return {
    id: WRITE_FIXTURE_WORKFLOW_ID,
    version: options.version ?? 1,
    contractFingerprint: FingerprintSchema.parse(options.contractFingerprint ?? WRITE_FIXTURE_FINGERPRINT),
    code: "wf",
    label: "Write Fixture",
    icon: "ShieldCheck",
    category: "operations",
    canonicalInput,
    inputSubject: "eid",
    surface: { shape: "single" },
    enqueue: options.enqueue ?? "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    details: [],
    identity: { matchKey: (input: z.output<typeof WriteFixtureInput>) => `eid:${input.eid}` },
    presentation: { title: (input: z.output<typeof WriteFixtureInput>) => `Write fixture ${input.eid}` },
    scenarios: ["write-fixture/happy"],
    ...(options.omittable === true ? { timeline: [{ key: "reading", label: "Read", nodes: ["read"] }, { key: "write", label: "Write", nodes: [WRITE_FIXTURE_NODE_ID],
      manual: { form: { fields: [{ key: "reason", label: "Reason", kind: "text" as const }] }, produces: {}, skips: [WRITE_FIXTURE_NODE_ID], skipsGatesAndTransactions: true as const } }] } : {}),
  } as const;
}
export const writeFixtureDescriptor = buildDescriptor("receipt");
export function unprovableWriteFixture() {
  const commit = oneTimeCommit(true);
  return { descriptor: buildDescriptor(commit), commit };
}
export const oneTimeWriteDescriptor = (commit = oneTimeCommit(false), options: FixtureDescriptorOptions = {}) => buildDescriptor(commit, options);
export const unverifiedWriteDescriptor = () => buildDescriptor(oneTimeCommit(false, false), { dryRun: "unsupported" });
export const writeFixtureTraversalDescriptor = buildDescriptor("receipt", { traversal: true });
export const writeFixtureOmittableDescriptor = buildDescriptor("receipt", { omittable: true });
export const writeFixtureMemoDescriptor = buildDescriptor("receipt", { memo: true });
export const writeFixtureDocumentDescriptor = buildDescriptor("receipt", { documentNumber: true });
export const writeFixtureParallelDescriptor = buildDescriptor("receipt", { enqueue: "allow-parallel" });
export const writeFixtureDescriptorWithoutDryRunArm = buildDescriptor("receipt", {
  contractFingerprint: FingerprintSchema.parse("d".repeat(64)),
  dryRun: "unsupported",
});
export function defineAuthoredDryRunDescriptor(): AnyWorkflowDescriptor {
  return defineWorkflowDescriptor({
    ...descriptorMetadata({}, WriteFixtureCanonicalInput),
    id: WorkflowIdSchema.parse("authored-dry-run-fixture"),
    contractFingerprint: FingerprintSchema.parse("e".repeat(64)),
    code: "ad",
    label: "Authored Dry Run Fixture",
    surfaces: {
      inputRun: {
        placeholder: "Enter an EID",
        parser: {
          split: { kind: "whole-text" },
          rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "eid" }],
        },
        supportsDryRun: true,
      },
    },
    presentation: { title: (input) => `Authored dry run ${input.eid}` },
    flow: flow(WriteFixtureInput)
      .transaction(WRITE_FIXTURE_NODE_ID, {
        dependsOn: [],
        prepare: { uses: WriteFixturePrepare, bind: ({ input }) => ({ eid: input.eid }) },
        commit: { uses: WriteFixtureCommit, bind: ({ input }) => ({ eid: input.eid }) },
        dryRun: "stop-after-prepare",
        probePolicy: "always",
        probeToFenceMaxMs: 30_000,
      })
      .build({
        schema: z.strictObject({ transactionId: z.string().min(1) }),
        dependsOn: [WRITE_FIXTURE_NODE_ID],
        derive: ({ outputs }) => ({ transactionId: outputs[WRITE_FIXTURE_NODE_ID].output.transactionId }),
      }),
  });
}
export const writeFixtureSaveDescriptor = buildDescriptor("save-verify");
export const WRITE_FIXTURE_MOVED_FINGERPRINT = FingerprintSchema.parse("f".repeat(64));
export const WRITE_FIXTURE_MOVED_EID = "10899999";
export const writeFixtureDescriptorAfterUnrelatedEdit = buildDescriptor("receipt", {
  contractFingerprint: WRITE_FIXTURE_MOVED_FINGERPRINT,
});
export const writeFixtureDescriptorWithMovedKey = buildDescriptor("receipt", {
  contractFingerprint: WRITE_FIXTURE_MOVED_FINGERPRINT,
  commitEid: WRITE_FIXTURE_MOVED_EID,
});
export const writeFixtureDescriptorWithMovedKeySameContract = buildDescriptor("receipt", { commitEid: WRITE_FIXTURE_MOVED_EID });
export const writeFixtureDescriptorWithDependencyAfterUnrelatedEdit = defineWorkflowDescriptor({
  ...descriptorMetadata({ contractFingerprint: WRITE_FIXTURE_MOVED_FINGERPRINT }, WriteFixtureCanonicalInput),
  flow: flow(WriteFixtureInput)
    .step("probe-evidence", WriteFixtureProbe, {
      dependsOn: [],
      bind: ({ input }) => ({ eid: input.eid }),
      replay: "checkpoint",
    })
    .transaction(WRITE_FIXTURE_NODE_ID, {
      dependsOn: ["probe-evidence"],
      prepare: { uses: WriteFixturePrepare, bind: ({ input }) => ({ eid: input.eid }) },
      commit: { uses: WriteFixtureCommit, bind: ({ input }) => ({ eid: input.eid }) },
      dryRun: "stop-after-prepare",
      probePolicy: "always",
      probeToFenceMaxMs: 30_000,
    })
    .build({
      schema: z.strictObject({ transactionId: z.string().min(1) }),
      dependsOn: [WRITE_FIXTURE_NODE_ID],
      derive: ({ outputs }) => ({ transactionId: outputs[WRITE_FIXTURE_NODE_ID].output.transactionId }),
    }),
});
export const writeFixtureDescriptorAtVersion2 = buildDescriptor("receipt", {
  contractFingerprint: WRITE_FIXTURE_MOVED_FINGERPRINT,
  version: 2,
});
export const writeFixtureDescriptorWithChangedInput = buildDescriptor("receipt", { contractFingerprint: WRITE_FIXTURE_MOVED_FINGERPRINT, memo: true });
export const writeFixtureSaveDescriptorAfterUnrelatedEdit = buildDescriptor("save-verify", {
  contractFingerprint: WRITE_FIXTURE_MOVED_FINGERPRINT,
});
export function writeFixtureTransactionNode(
  descriptor: AnyWorkflowDescriptor,
): Extract<RuntimeFlowNode, { kind: "transaction" }> {
  const node = descriptorRuntimeNodes(descriptor)
    .find((candidate): candidate is Extract<RuntimeFlowNode, { kind: "transaction" }> =>
      candidate.kind === "transaction");
  if (node === undefined) throw new Error("write fixture descriptor lost its transaction node");
  return node;
}
export function writeFixtureQueuedRun(options: Readonly<{
  runId?: string;
  itemId?: string;
  dryRun?: boolean;
}> = {}): Record<string, unknown> {
  return {
    envelope: {
      runId: options.runId ?? WRITE_FIXTURE_RUN_ID,
      workflow: WRITE_FIXTURE_WORKFLOW_ID,
      itemId: options.itemId ?? WRITE_FIXTURE_ITEM_ID,
      traceId: "wf-090000-2222",
      descriptorVersion: 1,
      contractFingerprint: WRITE_FIXTURE_FINGERPRINT, buildId: currentBuildId(),
      resolvedInstance: { ucpath: "prod" },
      configFingerprint: CONFIG_SNAPSHOT.fingerprint,
      configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId,
      shape: "single",
      priority: "bulk",
      dryRun: options.dryRun ?? false,
      attempt: 1,
      enqueuedAt: WRITE_FIXTURE_NOW,
    },
    input: {
      raw: { eid: WRITE_FIXTURE_EID },
      parsed: {
        schemaHash: deriveSchemaHash(WriteFixtureCanonicalInput, "output"),
        protectedBindings: [],
        value: { eid: WRITE_FIXTURE_EID },
      },
      ingressSchemaHash: deriveSchemaHash(WriteFixtureInput, "input"),
    },
    lifecycle: { state: "queued" },
    claimGeneration: 0,
    version: 1,
    createdAt: WRITE_FIXTURE_NOW,
    updatedAt: WRITE_FIXTURE_NOW,
  };
}

export function phasedWriteFixture(review: boolean | "bound" | "unrelated" | "checkpoint" = false, draftEid = () => String(WRITE_FIXTURE_EID), submitEid = () => String(WRITE_FIXTURE_EID)) {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = WriteFixtureCommit;
  const commit = defineTaskContract({ id, title, effect, launch: { state: "live" }, input, output, errorCodes, subject, scenarios, example,
    writeSafety: { ...writeSafety, idempotency: { ...writeSafety.idempotency, key: ({ eid }) => `${eid}|fixture-submit` } } });
  const prepare = { uses: WriteFixturePrepare, bind: ({ input }: { input: z.output<typeof WriteFixtureInput> }) => ({ eid: input.eid }) };
  const options = { prepare, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 } as const;
  const graph = flow(WriteFixtureInput)
    .branch("select", { dependsOn: [], choose: () => "draft", cases: { draft: ["draft"], skip: ["unused"] } })
    .step("unused", WriteFixtureProbe, { dependsOn: ["select"], replay: "always-rerun", bind: prepare.bind })
    .transaction("draft", { ...options, dependsOn: ["select"], commit: { uses: WriteFixtureSaveCommit, bind: () => ({ eid: EidSchema.parse(draftEid()) }) } });
  const decision = z.strictObject({ approved: z.boolean() });
  const bindSubmit = () => ({ eid: EidSchema.parse(submitEid()) });
  const definition = descriptorMetadata({}, WriteFixtureCanonicalInput);
  const approval = { dependsOn: [], label: "Release", result: decision, resolvedBy: "operator" } as const;
  const declined = { dependsOn: ["release"], label: "Declined", resolvedBy: "operator", result: decision,
      when: { kind: "not-equals", of: { from: "input", path: "eid" }, value: WRITE_FIXTURE_EID } } as const;
  if (review === "bound") return { commit, descriptor: defineWorkflowDescriptor({ ...definition, flow: flow(WriteFixtureInput)
    .step("eligible", eligibilityRead, { dependsOn: [], replay: "always-rerun", bind: bindSubmit })
    .transaction("draft", { ...options, dependsOn: ["eligible"],
      commit: { uses: WriteFixtureSaveCommit, bind: ({ outputs }) => ({ eid: outputs.eligible.eid }) } })
    .gate("approval", approval)
    .branch("release", { dependsOn: ["approval", "draft", "eligible"],
      choose: ({ outputs }) => outputs.approval.approved && outputs.eligible.eid === WRITE_FIXTURE_EID ? "yes" : "no",
      cases: { yes: [WRITE_FIXTURE_NODE_ID], no: ["declined"] } })
    .gate("declined", declined)
    .transaction(WRITE_FIXTURE_NODE_ID, { ...options, dependsOn: ["release"], commit: { uses: commit, bind: prepare.bind } })
    .build({ schema: decision, dependsOn: ["approval"], derive: ({ outputs }) => outputs.approval }) }) };
  const descriptor = review ? defineWorkflowDescriptor({ ...definition, flow: graph
    .step("eligible", eligibilityRead, { dependsOn: ["draft"], replay: review === "checkpoint" ? "checkpoint" : "always-rerun", bind: bindSubmit })
    .gate("approval", approval)
    .branch("release", { dependsOn: review === "unrelated" ? ["approval"] : ["approval", "draft", "eligible"],
      choose: ({ outputs }) => outputs.approval.approved && outputs.eligible?.eid === WRITE_FIXTURE_EID ? "yes" : "no",
      cases: { yes: [WRITE_FIXTURE_NODE_ID], no: ["declined"] } })
    .gate("declined", declined)
    .transaction(WRITE_FIXTURE_NODE_ID, { ...options, dependsOn: ["release"], commit: { uses: commit, bind: prepare.bind } })
    .build({ schema: decision, dependsOn: ["approval"], derive: ({ outputs }) => outputs.approval }) })
    : defineWorkflowDescriptor({ ...definition, flow: graph
    .transaction(WRITE_FIXTURE_NODE_ID, { ...options, dependsOn: ["draft"], commit: { uses: commit, bind: bindSubmit } })
    .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });
  return { descriptor, commit };
}

export const approvedWriteDescriptor = (external = false, beforePrepare?: () => void) => defineWorkflowDescriptor({ ...descriptorMetadata({}, WriteFixtureCanonicalInput),
  flow: flow(WriteFixtureInput).gate("approval", external ? {
      dependsOn: [], label: "Release", resolvedBy: "external", result: z.strictObject({ approved: z.boolean() }),
      subscribes: { kind: "external", sourceId: "release", correlationKey: "eid", event: WriteFixtureInput.extend({ approved: z.boolean() }) },
      resolve: (event: { approved: boolean }) => ({ approved: event.approved }),
    } : { dependsOn: [], label: "Release", result: z.strictObject({ approved: z.literal(true) }), resolvedBy: "operator" })
    .transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: ["approval"],
      prepare: { uses: WriteFixturePrepare, bind: ({ input }) => {
        beforePrepare?.();
        return { eid: input.eid };
      } },
      commit: { uses: WriteFixtureCommit, bind: ({ input }) => ({ eid: input.eid }) },
      dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000,
    }).build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }),
});
