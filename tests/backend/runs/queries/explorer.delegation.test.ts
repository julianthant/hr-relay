import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { READABLE_WORKFLOW_MODULES } from "../../../../src/backend/app/registries/workflow-registry.js";
import { nodeShape, type ExplorerModuleView } from "../../../../src/backend/runs/queries/explorer.js";
import { ExplorerWorkflowWireSchema, WorkflowExplorerWireSchema } from "../../../../src/models/dashboard/explorer.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { DelegationEdgeIdSchema, FingerprintSchema, ItemIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, composeWorkflowModule } from "../../../../src/workflow-kit/workflow-definition.js";
import { defineWorkflowDescriptor, descriptorRuntimeNodes, workflowProjections } from "../../../../src/workflow-kit/workflow.js";
import { registration as separationsKualiReadWorkflowRegistration } from "../../../../src/workflows/separations/index.js";
import { explorerQueryDeps, readFixtureExplorer } from "../../../support/fixtures/explorer-seams.js";

const separationsKualiReadWorkflow = separationsKualiReadWorkflowRegistration.proofs[1].definition;

const CLOCK = manualClock(new Date("2026-08-09T12:00:00.000Z"));
const HASH = FingerprintSchema.parse("c".repeat(64));

function syntheticDelegationModule(): ExplorerModuleView {
  const input = z.strictObject({
    route: z.enum(["single", "batch", "background"]),
  });
  const canonicalInput = defineCanonicalInput(input, input, [
    { route: "single" },
  ]);
  const childInput = z.strictObject({
    key: z.enum(["single", "batch-a", "batch-b", "background"]),
  });
  const childResult = z.strictObject({ complete: z.boolean() });
  const child = {
    id: WorkflowIdSchema.parse("unregistered-child"),
    input: childInput,
    result: childResult,
  };
  const childItemIds = {
    single: "00000000-0000-4000-8000-000000000001",
    "batch-a": "00000000-0000-4000-8000-000000000002",
    "batch-b": "00000000-0000-4000-8000-000000000003",
    background: "00000000-0000-4000-8000-000000000004",
  } as const;
  const childItemId = (value: z.output<typeof childInput>) =>
    ItemIdSchema.parse(childItemIds[value.key]);
  const graph = flow(input)
    .branch("select-child", {
      dependsOn: [],
      choose: ({ input: value }) => value.route,
      cases: {
        single: ["call-single"],
        batch: ["call-batch"],
        background: ["call-background"],
      },
    })
    .childRun("call-single", child, {
      label: "Single awaited child",
      dependsOn: ["select-child"],
      edgeId: DelegationEdgeIdSchema.parse("single-child-call"),
      cardinality: "one",
      bind: () => ({ key: "single" }),
      deriveChildItemId: childItemId,
      await: "terminal",
      join: "one",
      policy: {
        onChildFailed: "fail-parent",
        cascadeCancel: "cascade",
        afterChildRetry: "resume-parent",
        visibility: "inline",
      },
    })
    .childRun("call-batch", child, {
      label: "Settled child batch",
      dependsOn: ["select-child"],
      edgeId: DelegationEdgeIdSchema.parse("batch-child-call"),
      cardinality: "many",
      bind: () => [{ key: "batch-a" }, { key: "batch-b" }],
      deriveChildItemId: childItemId,
      await: "terminal",
      join: "all-settled",
      policy: {
        onChildFailed: "allow-partial",
        cascadeCancel: "independent",
        afterChildRetry: "manual-parent-resume",
        visibility: "linked",
      },
    })
    .childRun("call-background", child, {
      label: "Background child",
      dependsOn: ["select-child"],
      edgeId: DelegationEdgeIdSchema.parse("background-child-call"),
      cardinality: "one",
      bind: () => ({ key: "background" }),
      deriveChildItemId: childItemId,
      await: "none",
      join: "none",
      policy: {
        onChildFailed: "block-parent",
        cascadeCancel: "cascade",
        afterChildRetry: "manual-parent-resume",
        visibility: "hidden-unless-failed",
      },
    })
    .gate("completion", {
      dependsOn: ["call-single", "call-batch", "call-background"],
      label: "Completion",
      resolvedBy: "operator",
      result: z.strictObject({ complete: z.boolean() }),
    })
    .build({
      schema: z.strictObject({ complete: z.literal(true) }),
      dependsOn: ["completion"],
      derive: () => ({ complete: true as const }),
    });
  const descriptor = defineWorkflowDescriptor({
    id: "explorer-delegation-fixture",
    version: 1,
    contractFingerprint: FingerprintSchema.parse("d".repeat(64)),
    code: "edf",
    label: "Explorer Delegation Fixture",
    summary: "A typed graph fixture for Explorer metadata projection.",
    icon: "Search",
    category: "operations",
    canonicalInput,
    inputSubject: "none",
    surface: { shape: "single" },
    enqueue: "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    details: [],
    timeline: [
      { key: "selection", label: "Selection", nodes: ["select-child"] },
      {
        key: "delegations",
        label: "Delegations",
        nodes: ["call-single", "call-batch", "call-background"],
      },
      { key: "completion", label: "Completion", nodes: ["completion"] },
    ],
    nodePurposes: [
      {
        nodeId: "select-child",
        purpose: "Selects one declared child call site.",
      },
      { nodeId: "call-single", purpose: "Waits for one child workflow." },
      { nodeId: "call-batch", purpose: "Joins all child outcomes." },
      {
        nodeId: "call-background",
        purpose: "Enqueues a child without awaiting it.",
      },
      {
        nodeId: "completion",
        purpose: "Waits for the selected child call site to settle.",
      },
    ],
    identity: { matchKey: ({ route }) => `route:${route}` },
    presentation: { title: ({ route }) => `Route ${route}` },
    scenarios: ["explorer-delegation-fixture/happy"],
    flow: graph,
  });
  const role = defineWorkflowRole({ kind: "standalone" });
  return { descriptor, stores: [], role };
}

describe("the workflow explorer projection", () => {
  it("serves each module's declared role and refuses a harness with no composition beside it", () => {
    const wire = readFixtureExplorer(explorerQueryDeps(CLOCK, HASH));
    const roles = new Map(
      wire.workflows.map((workflow) => [String(workflow.id), workflow.role]),
    );
    assert.deepEqual(
      wire.workflows.map((workflow) => String(workflow.id)),
      READABLE_WORKFLOW_MODULES.map((module) => String(module.descriptor.id)),
    );
    assert.deepEqual(roles.get("separations"), { kind: "composition" });
    assert.equal(roles.has("separations-kuali-read"), false);
    assert.deepEqual(roles.get("person-lookup"), { kind: "composition" });
    assert.deepEqual(roles.get("onboarding"), { kind: "composition" });
    assert.deepEqual(roles.get("comp-update"), { kind: "composition" });
    assert.deepEqual(roles.get("process-eid"), { kind: "composition" });
    assert.deepEqual(roles.get("process-eid-row"), { kind: "composition" });
    assert.deepEqual(roles.get("process-eid-results"), { kind: "composition" });
    assert.deepEqual(roles.get("emergency-contact"), { kind: "composition" });
    assert.deepEqual(roles.get("oath-upload"), { kind: "composition" });
    assert.deepEqual(roles.get("oath-signature"), { kind: "composition" });
    assert.deepEqual(roles.get("kronos-pay-rule"), { kind: "composition" });
    assert.deepEqual(roles.get("emergency-contact-member"), { kind: "composition" });
    assert.equal(roles.has("onboarding-i9-search"), false);
    assert.deepEqual(
      wire.workflows.flatMap((workflow) =>
        workflow.nodes
          .filter(
            ({ shape }) =>
              shape.kind === "branch" || shape.kind === "child-run",
          )
          .map(({ id }) => `${String(workflow.id)}:${String(id)}`),
      ),
      ["process-eid:members", "process-eid:read-results", "onboarding:i9-lookup-child", "onboarding:i9-route", "salary-cost-transfer:route", "i9-check-start:read-documents", "i9-check-start:check-people", "emergency-contact:read-document", "emergency-contact:members",
        "oath-signature:signer-route", "oath-upload:read-document", "oath-upload:members", "onbase-import:read-document", "onbase-import:members",
        "comp-update:eligibility-route", "comp-update:work-history-route",
        "kronos-pay-rule:election-route", "standalone-ocr:read-document", "emergency-contact-member:onbase-filing",
        "i9-check:reference-person-lookup", "ocr:read-pages", "ocr:lookup-identities", "ocr:lookup-signers"],

    );
    for (const module of READABLE_WORKFLOW_MODULES) {
      const projected = wire.workflows.find(
        ({ id }) => id === module.descriptor.id,
      );
      assert.ok(
        projected,
        `the Explorer omits registered workflow ${String(module.descriptor.id)}`,
      );
      assert.deepEqual(
        projected.nodes.map(({ id, shape }) => [String(id), shape.kind]),
        module.descriptor.nodes.map(({ id, kind }) => [String(id), kind]),
      );
      assert.deepEqual(
        projected.timeline.map(({ key, label, nodes }) => ({
          key,
          label,
          nodes: nodes.map(String),
        })),
        module.descriptor.timeline.map(({ key, label, nodes }) => ({
          key,
          label,
          nodes: nodes.map(({ id }) => String(id)),
        })),
      );
      assert.deepEqual(
        projected.scenarios.map(({ scenarioId }) => String(scenarioId)),
        workflowProjections(module.descriptor).scenarios.map(String).sort(),
      );
      assert.ok(projected.scenarios.length > 0, `${String(module.descriptor.id)} serves no scenario`);
    }

    const harness = composeWorkflowModule(
      compileWorkflow(separationsKualiReadWorkflow),
      taskStoreRegistry.stores,
    );
    const withHarness = readFixtureExplorer({
      ...explorerQueryDeps(CLOCK, HASH),
      modules: [...READABLE_WORKFLOW_MODULES, harness],
    });
    const harnessRoles = new Map(
      withHarness.workflows.map((workflow) => [
        String(workflow.id),
        workflow.role,
      ]),
    );
    assert.deepEqual(harnessRoles.get("separations-kuali-read"), {
      kind: "chunk-harness",
      of: "separations",
      step: "kuali-extraction",
    });

    const orphaned = WorkflowExplorerWireSchema.safeParse({
      ...withHarness,
      workflows: withHarness.workflows.filter(
        (workflow) => String(workflow.id) !== "separations",
      ),
    });
    assert.equal(orphaned.success, false);
    assert.match(
      JSON.stringify(orphaned.error?.issues ?? []),
      /is served as a chunk harness of separations/u,
    );
  });

  it("projects the registered Onboarding delegation and its readable child without a start surface", () => {
    const wire = readFixtureExplorer(explorerQueryDeps(CLOCK, HASH));
    const onboarding = wire.workflows.find(workflow => workflow.id === "onboarding");
    assert.ok(onboarding);
    const lookup = wire.workflows.find(workflow => workflow.id === "i9-lookup"); assert.ok(lookup);
    assert.equal(lookup.surfaces.inputRun.state, "absent");
    const child = onboarding.nodes.find(node => node.id === "i9-lookup-child");
    assert.ok(child);
    assert.deepEqual(child.shape, {
      kind: "child-run", edgeId: "onboarding-i9-lookup", targetWorkflowId: "i9-lookup", cardinality: "many",
      await: "terminal", join: "all-settled", onChildFailed: "allow-partial", cascadeCancel: "cascade",
      afterChildRetry: "resume-parent", visibility: "inline",
    });
  });

  it("projects typed branch and repeated child-call metadata, and refuses a delegation to a workflow absent from the catalog", () => {
    const module = syntheticDelegationModule();
    const shapes = descriptorRuntimeNodes(module.descriptor).map((node) => ({ id: node.id, shape: nodeShape(node) }));
    const branch = shapes.find(({ id }) => String(id) === "select-child");
    assert.ok(branch, "the synthetic branch has no runtime node");
    assert.equal(branch.shape.kind, "branch");
    if (branch.shape.kind !== "branch") return;
    assert.deepEqual(
      branch.shape.cases.map(({ name, nodes }) => ({
        name,
        nodes: nodes.map(String),
      })),
      [
        { name: "single", nodes: ["call-single"] },
        { name: "batch", nodes: ["call-batch"] },
        { name: "background", nodes: ["call-background"] },
      ],
    );
    const calls = shapes.flatMap((node) =>
      node.shape.kind === "child-run"
        ? [{ nodeId: String(node.id), ...node.shape }]
        : [],
    );
    assert.deepEqual(
      calls.map((call) => call.nodeId),
      ["call-single", "call-batch", "call-background"],
    );
    assert.equal(new Set(calls.map(({ edgeId }) => edgeId)).size, 3);
    assert.deepEqual(
      calls.map((call) => ({
        targetWorkflowId: String(call.targetWorkflowId),
        cardinality: call.cardinality,
        await: call.await,
        join: call.join,
        onChildFailed: call.onChildFailed,
        cascadeCancel: call.cascadeCancel,
        afterChildRetry: call.afterChildRetry,
        visibility: call.visibility,
      })),
      [
        {
          targetWorkflowId: "unregistered-child",
          cardinality: "one",
          await: "terminal",
          join: "one",
          onChildFailed: "fail-parent",
          cascadeCancel: "cascade",
          afterChildRetry: "resume-parent",
          visibility: "inline",
        },
        {
          targetWorkflowId: "unregistered-child",
          cardinality: "many",
          await: "terminal",
          join: "all-settled",
          onChildFailed: "allow-partial",
          cascadeCancel: "independent",
          afterChildRetry: "manual-parent-resume",
          visibility: "linked",
        },
        {
          targetWorkflowId: "unregistered-child",
          cardinality: "one",
          await: "none",
          join: "none",
          onChildFailed: "block-parent",
          cascadeCancel: "cascade",
          afterChildRetry: "manual-parent-resume",
          visibility: "hidden-unless-failed",
        },
      ],
    );
    assert.throws(
      () => readFixtureExplorer({ ...explorerQueryDeps(CLOCK, HASH), modules: [module] }),
      /workflow explorer-delegation-fixture delegates to unregistered-child, which is absent from the catalog/u,
    );

    const entry = readFixtureExplorer(explorerQueryDeps(CLOCK, HASH)).workflows.find(({ id }) => String(id) === "onboarding");
    assert.ok(entry);
    const incompleteTimeline = ExplorerWorkflowWireSchema.safeParse({
      ...entry,
      timeline: [entry.timeline[0]],
    });
    assert.equal(incompleteTimeline.success, false);
    assert.match(
      JSON.stringify(incompleteTimeline.error?.issues ?? []),
      /timeline omits graph node/u,
    );
  });
});
