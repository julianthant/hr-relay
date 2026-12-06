import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import { RunRecordSchema } from "../../src/models/run/record.js";
import { deriveSchemaHash } from "../../src/models/validation/schema-bound-value.js";
import { defineCanonicalInput } from "../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../src/models/workflow/presentation.js";
import { delegationInvocationCommandId } from "../../src/rules/commands/lifecycle-command-id.js";
import { DelegationEdgeIdSchema, FingerprintSchema } from "../../src/rules/identity/ids.js";
import { manualClock } from "../../src/rules/time/clock.js";
import { flow } from "../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor, workflowTerminalResultExecution } from "../../src/workflow-kit/workflow.js";
import { FixtureChildWorkflow, FixtureReadReceipt, fixtureChildItemId } from "../support/fixtures/descriptor-fixtures.js";
import { HASH_A, LATER, NOW, UUID_1, UUID_4, UUID_6 } from "../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../support/fixtures/phase1f-run-fixtures.js";

const inputSchema = FixtureReadReceipt.input;
const input = inputSchema.parse({ eid: "10800000" });
const edgeId = DelegationEdgeIdSchema.parse("notify-child");
const policy = { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" } as const;
const childInput = { eid: input.eid, note: "Fixture" };
const graph = flow(inputSchema)
  .step("read", FixtureReadReceipt, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => input })
  .step("audit", FixtureReadReceipt, { dependsOn: ["read"], replay: "checkpoint", bind: ({ input }) => input })
  .childRun("notify", FixtureChildWorkflow, {
    dependsOn: ["audit"], edgeId, cardinality: "one", await: "none", join: "none", policy,
    bind: () => childInput, deriveChildItemId: fixtureChildItemId,
  })
  .build({
    schema: z.strictObject({ present: z.boolean() }),
    dependsOn: ["read"],
    derive: ({ outputs }) => ({ present: outputs.read.present }),
  });
const declaration = {
  id: "terminal-dependencies-fixture",
  version: 1,
  contractFingerprint: FingerprintSchema.parse(HASH_A),
  code: "tdf",
  label: "Terminal dependencies fixture",
  icon: "Search",
  category: "operations",
  canonicalInput: defineCanonicalInput(inputSchema, inputSchema, [input]),
  inputSubject: "eid",
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: {},
  details: [],
  identity: { matchKey: ({ eid }: typeof input) => `eid:${eid}` },
  presentation: { title: () => "Terminal dependencies fixture" },
  scenarios: ["terminal-dependencies-fixture/happy"],
} as const;
const descriptor = defineWorkflowDescriptor({ ...declaration, flow: graph });
const run = RunRecordSchema.parse({
  ...QUEUED_RUN,
  envelope: { ...QUEUED_RUN.envelope, workflow: descriptor.id },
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
const clock = manualClock(new Date(LATER));
const execution = workflowTerminalResultExecution(descriptor);

function checkpointEvidence(nodeId: "read" | "audit") {
  const { workflow, itemId, attempt, runId, descriptorVersion, contractFingerprint } = run.envelope;
  return {
    state: "resolved",
    nodeId,
    checkpoint: {
      workflowId: workflow, itemId, nodeId, attempt, claimGeneration: run.claimGeneration, runId,
      descriptorVersion, contractFingerprint, implFingerprint: HASH_A,
      output: { schemaHash: deriveSchemaHash(FixtureReadReceipt.output, "output"), value: { eid: input.eid, present: true } },
      provenance: [{ path: "present", source: "live", observedAt: NOW, originalObservedAt: NOW }],
      writtenAt: NOW,
    },
  };
}

function groupedTerminalResult(join: "all" | "all-settled" | "none") {
  const group = flow(inputSchema).childRun("notify", FixtureChildWorkflow, {
    dependsOn: [], edgeId, cardinality: "many", policy,
    ...(join === "none" ? { await: "none" as const, join } : { await: "terminal" as const, join }),
    bind: () => [], deriveChildItemId: fixtureChildItemId,
  }).build({
    schema: z.strictObject({ count: z.number() }),
    dependsOn: ["notify"],
    derive: ({ outputs }) => ({ count: z.array(z.unknown()).parse(outputs.notify).length }),
  });
  return workflowTerminalResultExecution(defineWorkflowDescriptor({ ...declaration, flow: group }));
}

describe("grouped terminal value dependencies", () => {
  it("passes the authenticated all-settled outcomes to the terminal derive", () => {
    const { runId: parentRunId, attempt } = run.envelope;
    const nodeId = "notify";
    const invocationCommandId = delegationInvocationCommandId({ runId: parentRunId, attempt, nodeId });
    const manifest = {
      manifestId: UUID_1, parentRunId, edgeId, cardinality: "many", join: "all-settled", policy,
      inputSchemaHash: deriveSchemaHash(FixtureChildWorkflow.input, "input"),
      resultSchemaHash: deriveSchemaHash(FixtureChildWorkflow.result, "output"),
      children: [], createdAt: NOW, manifestFingerprint: HASH_A,
    };
    const { record } = groupedTerminalResult("all-settled").build(run, [
      { state: "delegation-resolved", nodeId, parentRunId, edgeId, invocationCommandId, manifest, children: [] },
    ], clock);
    assert.deepEqual(record.result.value, { count: 0 });
    assert.deepEqual(record.dependencies, [
      { state: "delegation-resolved", nodeId, parentRunId, edgeId, invocationCommandId, manifest, members: [] },
    ]);
  });

  it.each(["all", "none"] as const)("refuses a grouped %s join as a terminal value dependency", join => {
    assert.throws(() => groupedTerminalResult(join), /terminal result dependency notify owns no output schema/u);
  });
});

describe("descriptor terminal dependency evidence", () => {
  it("refuses duplicate evidence for the required node", () => {
    const read = checkpointEvidence("read");
    assert.throws(() => execution.build(run, [read, read], clock), {
      message: "terminal dependency evidence contains a duplicate node identity",
    });
  });

  it("refuses missing evidence for the required node", () => {
    assert.throws(() => execution.build(run, [], clock), {
      message: "terminal dependency evidence does not match authenticated dependsOn; missing=read extra=none",
    });
  });

  it("refuses checkpoint evidence for a node outside the result's dependencies", () => {
    assert.throws(() => execution.build(run, [checkpointEvidence("read"), checkpointEvidence("audit")], clock), {
      message: "terminal dependency evidence does not match authenticated dependsOn; missing=none extra=audit",
    });
  });

  it("retains delegation evidence for a node outside the result's dependencies", () => {
    const { runId: parentRunId, attempt } = run.envelope;
    const nodeId = "notify";
    const invocationCommandId = delegationInvocationCommandId({ runId: parentRunId, attempt, nodeId });
    const manifest = {
      manifestId: UUID_1, parentRunId, edgeId, cardinality: "one", join: "none", policy,
      inputSchemaHash: deriveSchemaHash(FixtureChildWorkflow.input, "input"),
      resultSchemaHash: deriveSchemaHash(FixtureChildWorkflow.result, "output"),
      children: [{ dependencyId: UUID_4, childRunId: UUID_6, childItemId: fixtureChildItemId(childInput), canonicalInputFingerprint: HASH_A }],
      createdAt: NOW, manifestFingerprint: HASH_A,
    };
    const delegation = { state: "delegation-resolved", nodeId, parentRunId, edgeId, invocationCommandId, manifest, children: [] };

    const { record } = execution.build(run, [checkpointEvidence("read"), delegation], clock);

    assert.deepEqual(record.result.value, { present: true });
    assert.deepEqual(record.dependencies.map(({ nodeId, state }) => ({ nodeId, state })), [
      { nodeId: "read", state: "resolved" },
      { nodeId: "notify", state: "delegation-resolved" },
    ]);
    assert.deepEqual(record.dependencies[1], {
      state: "delegation-resolved", nodeId, parentRunId, edgeId, invocationCommandId, manifest, members: [],
    });
  });
});
