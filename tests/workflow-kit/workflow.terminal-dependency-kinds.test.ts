import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, it } from "vitest";
import { z } from "zod";
import { RunRecordSchema } from "../../src/models/run/record.js";
import {
  RunDryRunPreviewResultSchema,
  RunResultRecordSchema,
  deriveCheckpointOutputDigest,
  deriveCheckpointProvenanceDigest,
  deriveRunResultDigest,
  deriveTerminalDependencyDigest,
  terminalGateDependencyRecord,
} from "../../src/models/run/result.js";
import { deriveSchemaHash } from "../../src/models/validation/schema-bound-value.js";
import { defineCanonicalInput } from "../../src/models/workflow/canonical-input.js";
import { OperatorGateResultRecordSchema, deriveGateResultCheckpointFingerprint } from "../../src/models/workflow/gates.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../src/models/workflow/presentation.js";
import { delegationInvocationCommandId } from "../../src/rules/commands/lifecycle-command-id.js";
import { DelegationEdgeIdSchema, FingerprintSchema, NodeIdSchema } from "../../src/rules/identity/ids.js";
import { manualClock } from "../../src/rules/time/clock.js";
import { flow } from "../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor, workflowTerminalResultExecution } from "../../src/workflow-kit/workflow.js";
import { FixtureChildResult, FixtureChildWorkflow, FixtureReadReceipt, fixtureChildItemId } from "../support/fixtures/descriptor-fixtures.js";
import { HASH_A, HASH_B, LATER, NOW, UUID_1, UUID_4, UUID_5, UUID_6, UUID_7 } from "../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../support/fixtures/phase1f-run-fixtures.js";
import { createGuardProgram } from "../support/helpers/caching-compiler-host.js";

it("reports TS1360 at the terminal dispatch for an unhandled model state", () => {
  const model = fileURLToPath(new URL("../../src/models/run/result.ts", import.meta.url));
  const dispatch = fileURLToPath(new URL("../../src/workflow-kit/workflow-terminal.ts", import.meta.url));
  const original = readFileSync(model, "utf8");
  const start = 'export const TerminalDependencyEvidenceSchema = z.discriminatedUnion("state", [';
  assert.ok(original.includes(start));
  const additionalState = '  z.strictObject({ state: z.literal("proof-unhandled"), nodeId: NodeIdSchema }),';
  const changed = original.replace(start, `${start}\n${additionalState}`);
  const diagnostics = (sources?: ReadonlyMap<string, string>) => {
    const program = createGuardProgram([dispatch], {
      target: ts.ScriptTarget.ES2024,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      skipLibCheck: true,
      types: ["node"],
    }, sources);
    const source = program.getSourceFile(dispatch);
    assert.ok(source);
    return program.getSemanticDiagnostics(source);
  };
  assert.deepEqual(diagnostics(), []);
  const errors = diagnostics(new Map([[model, changed]]));
  assert.equal(errors.length, 1);
  const [error] = errors;
  assert.equal(error.code, 1360);
  const message = ts.flattenDiagnosticMessageText(error.messageText, "\n");
  assert.match(message, /proof-unhandled.*never/u);
  console.info(`TS${error.code}: ${message}`);
});

const inputSchema = FixtureReadReceipt.input;
const input = inputSchema.parse({ eid: "10800000" });
const edgeId = DelegationEdgeIdSchema.parse("notify-child");
const policy = { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" } as const;
const childInput = { eid: input.eid, note: "Fixture" };
const approvalSchema = z.strictObject({ approved: z.boolean() });

// One result dependency per evidence kind.
const graph = flow(inputSchema)
  .step("read", FixtureReadReceipt, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => input })
  .step("typed", FixtureReadReceipt, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => input })
  .step("skipped", FixtureReadReceipt, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => input })
  .step("conditional", FixtureReadReceipt, {
    dependsOn: ["read"], replay: "checkpoint", bind: ({ input }) => input,
    when: { kind: "is-false", of: { from: "node", nodeId: "read", path: "present" } },
  })
  .gate("approval", { dependsOn: ["read"], label: "Approval", resolvedBy: "operator", result: approvalSchema })
  .childRun("notify", FixtureChildWorkflow, {
    dependsOn: ["approval"], edgeId, cardinality: "one", await: "terminal", join: "one", policy,
    bind: () => childInput, deriveChildItemId: fixtureChildItemId,
  })
  .build({
    schema: z.strictObject({ read: z.boolean(), typed: z.boolean(), approved: z.boolean(), acknowledged: z.boolean() }),
    dependsOn: ["read", "typed", "skipped", "conditional", "approval", "notify"],
    derive: ({ outputs }) => ({
      read: outputs.read.present,
      typed: outputs.typed.present,
      approved: outputs.approval.approved,
      acknowledged: outputs.notify.state === "done" && outputs.notify.output.acknowledged,
    }),
  });
const descriptor = defineWorkflowDescriptor({
  id: "terminal-dependency-kinds-fixture",
  version: 1,
  contractFingerprint: FingerprintSchema.parse(HASH_A),
  code: "tdk",
  label: "Terminal dependency kinds fixture",
  icon: "Search",
  category: "operations",
  canonicalInput: defineCanonicalInput(inputSchema, inputSchema, [input]),
  inputSubject: "eid",
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: {},
  details: [],
  identity: { matchKey: ({ eid }) => `eid:${eid}` },
  presentation: { title: () => "Terminal dependency kinds fixture" },
  scenarios: ["terminal-dependency-kinds-fixture/happy"],
  timeline: [
    { key: "reading", label: "Reading", nodes: ["read"] },
    {
      key: "typing", label: "Typing", nodes: ["typed"],
      manual: {
        form: { fields: [{ key: "present", label: "Present", kind: "boolean" }] },
        produces: { typed: ({ facts }) => ({ eid: input.eid, present: facts.present }) },
      },
    },
    { key: "skipping", label: "Skipping", nodes: ["skipped"], manual: { off: "manual", form: { fields: [] }, produces: {}, skips: ["skipped"] } },
    { key: "checking", label: "Checking", nodes: ["conditional"] },
    { key: "approving", label: "Approving", nodes: ["approval"] },
    { key: "notifying", label: "Notifying", nodes: ["notify"] },
  ],
  flow: graph,
});

const TYPING = { step: "typing", facts: { present: true } };
const SKIPPING = { step: "skipping", facts: {} };

function runWith(envelope: object = {}) {
  return RunRecordSchema.parse({
    ...QUEUED_RUN,
    envelope: { ...QUEUED_RUN.envelope, workflow: descriptor.id, stepOmissions: [TYPING, SKIPPING], ...envelope },
    input: {
      raw: input,
      ingressSchemaHash: deriveSchemaHash(inputSchema, "input"),
      parsed: { schemaHash: deriveSchemaHash(descriptor.canonicalInput, "output"), protectedBindings: [], value: input },
    },
    lifecycle: { state: "running", workerId: "worker-1", claimedAt: NOW, heartbeatAt: LATER, currentNodeId: "notify" },
    claimGeneration: 1,
    version: 2,
    updatedAt: LATER,
  });
}

const run = runWith();
const { runId, itemId, attempt, configFingerprint, configSnapshotId } = run.envelope;
const clock = manualClock(new Date(LATER));
const execution = workflowTerminalResultExecution(descriptor);
const OUTPUT_HASH = deriveSchemaHash(FixtureReadReceipt.output, "output");
const output = { schemaHash: OUTPUT_HASH, value: { eid: input.eid, present: true } };

const checkpoint = {
  workflowId: descriptor.id, itemId, nodeId: "read", attempt, claimGeneration: 1, runId,
  descriptorVersion: 1, contractFingerprint: HASH_A, implFingerprint: HASH_B, output,
  provenance: [{ path: "present", source: "live", observedAt: NOW, originalObservedAt: NOW }],
  writtenAt: NOW,
};
const asserted = { state: "asserted", nodeId: "typed", step: "typing", assertedAt: NOW, output };

const approval = { schemaHash: deriveSchemaHash(approvalSchema, "output"), value: { approved: true } };
const gate = OperatorGateResultRecordSchema.parse({
  runId, nodeId: "approval", gateId: "approval", commandId: UUID_1, expectedVersion: 2,
  resolvedBy: "local-operator", resolvedAt: NOW,
  checkpointFingerprint: deriveGateResultCheckpointFingerprint(approval), result: approval,
});

const childIdentity = {
  runId: UUID_6, itemId: fixtureChildItemId(childInput), workflowId: FixtureChildWorkflow.id,
  attempt: 1, descriptorVersion: 1, contractFingerprint: HASH_B,
};
function childResult(schema: z.ZodType, value: object) {
  const { itemId: _itemId, ...identity } = childIdentity;
  const result = { schemaHash: deriveSchemaHash(schema, "output"), value };
  return RunResultRecordSchema.parse({
    ...identity, configFingerprint, configSnapshotId,
    resultSchemaHash: result.schemaHash, result, resultDigest: deriveRunResultDigest(result),
    dependencies: [], dependencyDigest: deriveTerminalDependencyDigest([]), createdAt: NOW,
  });
}
const acknowledged = childResult(FixtureChildResult, { acknowledged: true });
const previewed = childResult(RunDryRunPreviewResultSchema, {
  kind: "dry-run-preview", externalCommit: "none", coverage: { state: "full" }, steps: [{ nodeId: "probe", state: "exercised" }],
});
const childRun = { ...childIdentity, lifecycle: "done" };
const child = { state: "child-resolved", nodeId: "notify", parentRunId: runId, edgeId, childRun, result: acknowledged };

const manifest = {
  manifestId: UUID_5, parentRunId: runId, edgeId, cardinality: "one", join: "one", policy,
  inputSchemaHash: deriveSchemaHash(FixtureChildWorkflow.input, "input"),
  resultSchemaHash: deriveSchemaHash(FixtureChildResult, "output"),
  children: [{ dependencyId: UUID_4, childRunId: UUID_6, childItemId: childIdentity.itemId, canonicalInputFingerprint: HASH_A }],
  createdAt: NOW, manifestFingerprint: HASH_A,
};
function member(result: typeof acknowledged, envelope: object = {}) {
  return {
    result,
    run: RunRecordSchema.parse({
      ...QUEUED_RUN,
      envelope: {
        ...QUEUED_RUN.envelope, runId: UUID_6, itemId: childIdentity.itemId, workflow: childIdentity.workflowId, contractFingerprint: HASH_B,
        parent: { runId, edgeId, tracePrefix: run.envelope.traceId }, ...envelope,
      },
      lifecycle: { state: "terminal", outcome: "done", endedAt: NOW },
      completion: {
        kind: "done", schemaVersion: 1, expectedVersion: 1, claim: { workerId: "worker-1", claimGeneration: 1 },
        authorizedAt: NOW, resultDigest: result.resultDigest,
      },
      claimGeneration: 1,
      version: 2,
    }),
  };
}
const delegation = {
  state: "delegation-resolved", nodeId: "notify", parentRunId: runId, edgeId, manifest,
  invocationCommandId: delegationInvocationCommandId({ runId, attempt, nodeId: "notify" }),
  children: [member(acknowledged)],
};

const evidence = {
  read: { state: "resolved", nodeId: "read", checkpoint },
  typed: asserted,
  skipped: { state: "not-run", nodeId: "skipped", reason: "step-omitted" },
  conditional: { state: "not-run", nodeId: "conditional", reason: "condition-false" },
  approval: { state: "gate-resolved", nodeId: "approval", gate },
  notify: child,
};
type EvidenceOverrides = Partial<Record<keyof typeof evidence, object>>;

function build(overrides: EvidenceOverrides = {}, currentRun = run) {
  return execution.build(currentRun, Object.values({ ...evidence, ...overrides }), clock).record;
}
function dependency(nodeId: keyof typeof evidence, overrides: EvidenceOverrides = {}) {
  return build(overrides).dependencies.find((entry) => entry.nodeId === nodeId);
}
function refuses(message: string, overrides: EvidenceOverrides, currentRun = run) {
  assert.throws(() => build(overrides, currentRun), { message });
}

it("derives the result from one accepted dependency of each kind", () => {
  const record = build();
  assert.deepEqual(record.result.value, { read: true, typed: true, approved: true, acknowledged: true });
  assert.deepEqual(record.dependencies.map(({ nodeId, state }) => [nodeId, state]), [
    ["read", "resolved"], ["typed", "asserted"], ["skipped", "not-run"],
    ["conditional", "not-run"], ["approval", "gate-resolved"], ["notify", "child-resolved"],
  ]);
});

describe("resolved dependency", () => {
  const readWith = (changes: object) => ({ read: { ...evidence.read, checkpoint: { ...checkpoint, ...changes } } });

  it("records the checkpoint identity and digests", () => {
    assert.deepEqual(dependency("read"), {
      state: "resolved", nodeId: "read",
      checkpoint: { workflowId: descriptor.id, itemId, attempt, claimGeneration: 1, runId },
      outputSchemaHash: OUTPUT_HASH, descriptorVersion: 1, contractFingerprint: HASH_A, implFingerprint: HASH_B,
      outputDigest: deriveCheckpointOutputDigest(output),
      provenanceDigest: deriveCheckpointProvenanceDigest(checkpoint.provenance),
    });
  });

  it("refuses another node's checkpoint", () => {
    refuses("terminal dependency read carries checkpoint typed", readWith({ nodeId: "typed" }));
  });

  it("refuses a checkpoint of another workflow or item", () => {
    const owner = `${descriptor.id}/${itemId}`;
    refuses(`terminal dependency read checkpoint belongs to fixture-child/${itemId}, not ${owner}`, readWith({ workflowId: "fixture-child" }));
    refuses(`terminal dependency read checkpoint belongs to ${descriptor.id}/${UUID_7}, not ${owner}`, readWith({ itemId: UUID_7 }));
  });

  it("refuses a checkpoint from a later attempt", () => {
    refuses("terminal dependency read checkpoint attempt 2 is newer than run attempt 1", readWith({ attempt: 2 }));
  });

  it("refuses a checkpoint of another descriptor version or contract", () => {
    const message = `terminal dependency read checkpoint descriptor binding does not match ${descriptor.id}`;
    refuses(message, readWith({ descriptorVersion: 2 }));
    refuses(message, readWith({ contractFingerprint: HASH_B }));
  });

  it("refuses a checkpoint under another output schema", () => {
    refuses(`terminal dependency read checkpoint output schema ${HASH_B} does not match ${OUTPUT_HASH}`,
      readWith({ output: { ...output, schemaHash: HASH_B } }));
  });
});

describe("not-run dependency", () => {
  const notRun = (nodeId: string, reason: string) => ({ [nodeId]: { state: "not-run", nodeId, reason } });

  it("records the reason", () => {
    assert.deepEqual(dependency("conditional"), { state: "not-run", nodeId: "conditional", reason: "condition-false" });
    for (const reason of ["step-omitted", "required-evidence-unavailable"]) {
      assert.deepEqual(dependency("skipped", notRun("skipped", reason)), { state: "not-run", nodeId: "skipped", reason });
    }
  });

  it("refuses operator-asserted as a not-run reason", () => {
    refuses("terminal dependency typed cannot be marked not-run as operator-asserted; "
      + "an asserted node carries its output in the asserted evidence arm", notRun("typed", "operator-asserted"));
  });

  it("refuses step-omitted for a node of no omittable step", () => {
    refuses("terminal dependency read belongs to no omittable step and cannot be marked step-omitted", notRun("read", "step-omitted"));
  });

  it("refuses step-omitted when the run kept the step", () => {
    refuses("terminal dependency skipped is marked step-omitted but this run did not omit \"skipping\"",
      {}, runWith({ stepOmissions: [TYPING] }));
  });

  it("refuses to skip an unconditional node", () => {
    refuses("terminal dependency read is unconditional and cannot be marked not-run", notRun("read", "condition-false"));
  });

  it("refuses a reason other than the node's own condition", () => {
    refuses("terminal dependency conditional not-run reason branch-not-selected does not match authenticated reason condition-false",
      notRun("conditional", "branch-not-selected"));
  });
});

describe("asserted dependency", () => {
  it("records the step and the typed output's digest", () => {
    assert.deepEqual(dependency("typed"), {
      state: "asserted", nodeId: "typed", step: "typing", assertedAt: NOW,
      outputSchemaHash: OUTPUT_HASH, outputDigest: deriveCheckpointOutputDigest(output),
    });
  });

  it("refuses a node no step omission produces", () => {
    refuses("terminal dependency read is not producible by any step omission and cannot be asserted",
      { read: { ...asserted, nodeId: "read" } });
  });

  it("refuses a step other than the node's own", () => {
    refuses("terminal dependency typed is asserted for step \"skipping\", but its declared omittable step is \"typing\"",
      { typed: { ...asserted, step: "skipping" } });
  });

  it("refuses a step the run did not omit", () => {
    refuses("terminal dependency typed is asserted for step \"typing\", which this run did not omit",
      {}, runWith({ stepOmissions: [SKIPPING] }));
  });

  it("refuses an output under another schema", () => {
    refuses(`terminal dependency typed asserted output schema ${HASH_B} does not match ${OUTPUT_HASH}`,
      { typed: { ...asserted, output: { ...output, schemaHash: HASH_B } } });
  });
});

describe("gate dependency", () => {
  it("records the gate reference and digests", () => {
    assert.deepEqual(dependency("approval"), {
      state: "gate-resolved", nodeId: "approval", gate: { runId, gateId: "approval" },
      resultSchemaHash: approval.schemaHash, checkpointFingerprint: gate.checkpointFingerprint,
      recordDigest: terminalGateDependencyRecord(NodeIdSchema.parse("approval"), gate).recordDigest,
    });
  });

  const { commandId: _commandId, resolvedBy: _resolvedBy, ...settled } = gate;
  const source = {
    kind: "workflow", sourceId: "fixture-child", eventId: "event-1", eventDigest: HASH_A,
    correlationKey: "key-1", correlationDigest: HASH_A, attempt: 1,
  };
  it.each<[string, EvidenceOverrides]>([
    ["a node that is not a gate", { read: { ...evidence.approval, nodeId: "read" } }],
    ["another result schema", { approval: { ...evidence.approval, gate: { ...gate, result: { ...approval, schemaHash: HASH_B } } } }],
    ["a source settlement of an operator gate", { approval: { ...evidence.approval, gate: { ...settled, source } } }],
    ["another run's gate", { approval: { ...evidence.approval, gate: { ...gate, runId: UUID_7 } } }],
  ])("refuses %s", (_name, overrides) => {
    refuses("terminal-gate-dependency-identity-mismatch", overrides);
  });
});

describe("child dependency", () => {
  it("records the child's identity and result digests", () => {
    assert.deepEqual(dependency("notify"), {
      state: "child-resolved", nodeId: "notify", parentRunId: runId, edgeId,
      child: {
        ...childIdentity, resultSchemaHash: acknowledged.resultSchemaHash,
        resultDigest: acknowledged.resultDigest, dependencyDigest: acknowledged.dependencyDigest,
      },
    });
  });

  it("refuses a node that is not a single awaited child", () => {
    refuses("terminal-child-dependency-shape-mismatch", { read: { ...child, nodeId: "read" } });
  });

  it("refuses a child preview outside a delegation group", () => {
    refuses("terminal-child-preview-requires-group", { notify: { ...child, result: previewed } });
  });

  it.each<[string, object]>([
    ["parent run", { parentRunId: UUID_7 }],
    ["edge", { edgeId: "other-edge" }],
    ["target workflow", { childRun: { ...childRun, workflowId: "other-child" }, result: { ...acknowledged, workflowId: "other-child" } }],
    ["result run", { result: { ...acknowledged, runId: UUID_7 } }],
    ["result workflow", { result: { ...acknowledged, workflowId: "other-child" } }],
    ["result attempt", { result: { ...acknowledged, attempt: 2 } }],
    ["result descriptor version", { result: { ...acknowledged, descriptorVersion: 2 } }],
    ["result contract", { result: { ...acknowledged, contractFingerprint: HASH_A } }],
    ["result schema", { result: childResult(approvalSchema, { approved: true }) }],
  ])("refuses a mismatched %s", (_name, changes) => {
    refuses("terminal-child-dependency-identity-mismatch", { notify: { ...child, ...changes } });
  });
});

describe("delegation dependency", () => {
  it("records a single awaited member as its child dependency", () => {
    assert.deepEqual(build({ notify: delegation }), build());
  });

  it("refuses a node that is not a child run", () => {
    refuses("terminal-delegation-dependency-identity-mismatch", { read: { ...delegation, nodeId: "read" } });
  });

  it.each<[string, object]>([
    ["parent run", { parentRunId: UUID_7 }],
    ["edge", { edgeId: "other-edge" }],
    ["invocation command", { invocationCommandId: UUID_7 }],
    ["cardinality", { manifest: { ...manifest, cardinality: "many", join: "all" } }],
    ["join", { manifest: { ...manifest, join: "none" } }],
    ["policy", { manifest: { ...manifest, policy: { ...policy, onChildFailed: "allow-partial" } } }],
    ["input schema", { manifest: { ...manifest, inputSchemaHash: HASH_B } }],
    ["result schema", { manifest: { ...manifest, resultSchemaHash: HASH_B } }],
    ["member workflow", { children: [member(acknowledged, { workflow: "other-child" })] }],
    ["member dry-run flag", { children: [member(acknowledged, { dryRun: true })] }],
  ])("refuses a mismatched %s", (_name, changes) => {
    refuses("terminal-delegation-dependency-identity-mismatch", { notify: { ...delegation, ...changes } });
  });

  it("refuses a member preview as workflow output", () => {
    refuses("terminal-preview-is-not-workflow-output",
      { notify: { ...delegation, children: [member(previewed, { dryRun: true })] } }, runWith({ dryRun: true }));
  });
});
