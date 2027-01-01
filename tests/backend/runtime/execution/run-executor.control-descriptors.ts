import { WriteFixturePrepare, WriteFixtureCommit, WRITE_FIXTURE_EID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { plan1Contract } from "../../../support/fixtures/plan1-operation-workflows.js";
import { z } from "zod";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { DelegationEdgeIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { HASH_A } from "../../../support/fixtures/phase1c-contract-fixtures.js";

export const ControlInput = z.strictObject({
  name: z.string().min(1),
  route: z.enum(["left", "right"]).default("left"),
});
const ControlCanonicalInput = defineCanonicalInput(
  ControlInput,
  z.strictObject({ name: z.string().min(1), route: z.enum(["left", "right"]) }),
  [{ name: "Sampleworker, Casefixture" }, { name: "Morrow, Bea", route: "right" }],
);
export const GateResultSchema = z.strictObject({ approved: z.boolean() });

export function descriptorMeta(id: string, code: string) {
  return {
    id,
    version: 1,
    contractFingerprint: HASH_A,
    code,
    label: "Control fixture",
    icon: "Search",
    category: "operations",
    canonicalInput: ControlCanonicalInput,
    inputSubject: "name",
    surface: { shape: "single" },
    enqueue: "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    details: [],
    identity: { matchKey: (input: z.output<typeof ControlInput>) => `name:${input.name}` },
    presentation: { title: (input: z.output<typeof ControlInput>) => input.name },
    scenarios: [`${id}/happy`],
  } as const;
}

function gateBranch(right: readonly string[]) {
  return flow(ControlInput)
    .branch("route", {
      dependsOn: [],
      choose: ({ input }) => input.route,
      cases: { left: ["left-gate"], right },
    })
    .gate("left-gate", {
      dependsOn: ["route"],
      label: "Left approval",
      resolvedBy: "operator",
      result: GateResultSchema,
    })
    .gate("right-gate", {
      dependsOn: ["route"],
      label: "Right approval",
      resolvedBy: "operator",
      result: GateResultSchema,
    });
}
const gateBranchFlow = gateBranch(["right-gate"])
  .build({
    schema: z.strictObject({ route: z.enum(["left", "right"]) }),
    dependsOn: [],
    derive: ({ input }) => ({ route: input.route }),
  });

export const gateBranchDescriptor = defineWorkflowDescriptor({
  ...descriptorMeta("control-gate-branch", "cg"),
  flow: gateBranchFlow,
});

export const transactionGateBranchDescriptor = defineWorkflowDescriptor({
  ...descriptorMeta("control-transaction-gate-branch", "ctg"),
  flow: gateBranch(["right-gate", "right-transaction"])
    .transaction("right-transaction", {
      dependsOn: ["right-gate"],
      prepare: { uses: WriteFixturePrepare, bind: () => ({ eid: WRITE_FIXTURE_EID }) },
      commit: { uses: WriteFixtureCommit, bind: () => ({ eid: WRITE_FIXTURE_EID }) },
      dryRun: "stop-after-prepare",
      probePolicy: "always",
      probeToFenceMaxMs: 45_000,
    })
    .build({
      schema: z.strictObject({ route: z.enum(["left", "right"]) }),
      dependsOn: [],
      derive: ({ input }) => ({ route: input.route }),
    }),
});

const settledParallelFlow = flow(ControlInput)
  .parallel("fan", [
    { id: "a", nodes: ["gate-a"] },
    { id: "b", nodes: ["gate-b"] },
  ], { join: "all-settled" })
  .gate("gate-a", { dependsOn: ["fan"], label: "A", resolvedBy: "operator", result: GateResultSchema })
  .gate("gate-b", { dependsOn: ["fan"], label: "B", resolvedBy: "operator", result: GateResultSchema })
  .build({
    schema: z.strictObject({ ok: z.boolean() }),
    dependsOn: [],
    derive: () => ({ ok: true }),
  });

export const settledParallelDescriptor = defineWorkflowDescriptor({
  ...descriptorMeta("control-parallel-settled", "cp"),
  flow: settledParallelFlow,
});

const childResult = z.strictObject({ ok: z.boolean() });
export const childLeafDescriptor = defineWorkflowDescriptor({
  ...descriptorMeta("control-child-leaf", "cl"),
  flow: flow(ControlInput)
    .step("observe", plan1Contract, { dependsOn: [], replay: "checkpoint",
      bind: ({ input }) => ({ emplId: "10800000", text: input.name, mode: "ok" as const }) })
    .build({ schema: childResult, dependsOn: ["observe"], derive: () => ({ ok: true }) }),
});
const childTarget = {
  id: childLeafDescriptor.id,
  input: ControlInput,
  result: childResult,
};

const childRunFlow = flow(ControlInput)
  .childRun("delegate", childTarget, {
    dependsOn: [],
    edgeId: DelegationEdgeIdSchema.parse("control-delegate"),
    cardinality: "one",
    bind: ({ input }) => input,
    deriveChildItemId: (_input, identity) => identity.canonicalItemId,
    await: "terminal",
    join: "one",
    policy: {
      onChildFailed: "fail-parent",
      cascadeCancel: "cascade",
      afterChildRetry: "resume-parent",
      visibility: "inline",
    },
  })
  .build({
    schema: z.strictObject({ ok: z.boolean() }),
    dependsOn: [],
    derive: () => ({ ok: true }),
  });

export const childRunDescriptor = defineWorkflowDescriptor({
  ...descriptorMeta("control-child-run", "cc"),
  flow: childRunFlow,
});

export const conditionalGateDescriptor = defineWorkflowDescriptor({
  ...descriptorMeta("conditional-gate-fixture", "cq"),
  flow: flow(ControlInput)
    .gate("review", {
      dependsOn: [],
      label: "Review",
      resolvedBy: "operator",
      result: GateResultSchema,
      when: { kind: "equals", of: { from: "input", path: "route" }, value: "right" },
    })
    .build({
      schema: z.strictObject({ done: z.boolean() }),
      dependsOn: ["review"],
      derive: () => ({ done: true }),
    }),
});

const SOURCE_EVENT = z.strictObject({ ticket: z.string().min(1), created: z.boolean() });
const CHILD_TERMINAL_EVENT = z.strictObject({
  ticket: z.string().min(1),
  terminal: z.enum(["done", "failed"]),
  complete: z.boolean(),
});
export const SOURCE_APPROVAL = z.strictObject({ approved: z.boolean(), note: z.string() });
const sourceGateFlow = flow(ControlInput)
  .gate("approval", { dependsOn: [], label: "Approval", resolvedBy: "operator", result: SOURCE_APPROVAL })
  .gate("ticket-created", {
    dependsOn: ["approval"],
    label: "Ticket created",
    resolvedBy: "external",
    subscribes: {
      kind: "external",
      sourceId: "source-fixture",
      event: SOURCE_EVENT,
      correlationKey: "ticket",
    },
    result: z.strictObject({ created: z.boolean() }),
    resolve: (event: z.output<typeof SOURCE_EVENT>) => ({ created: event.created }),
  })
  .build({ schema: z.strictObject({ created: z.boolean() }), dependsOn: ["ticket-created"],
    derive: ({ outputs }) => ({ created: outputs["ticket-created"].created }) });
export const sourceGateDescriptor = defineWorkflowDescriptor({
  ...descriptorMeta("source-gate-fixture", "sg"),
  flow: sourceGateFlow,
});
export const sourceChildRef = {
  id: WorkflowIdSchema.parse("source-child-fixture"),
  input: ControlInput,
  result: z.strictObject({ complete: z.boolean() }),
};
export const childTerminalGateDescriptor = defineWorkflowDescriptor({
  ...descriptorMeta("child-terminal-gate-fixture", "ct"),
  flow: flow(ControlInput)
    .gate("children-complete", {
      dependsOn: [],
      label: "Children complete",
      resolvedBy: "children-terminal",
      subscribes: {
        kind: "workflow",
        workflow: sourceChildRef,
        event: CHILD_TERMINAL_EVENT,
        correlationKey: "ticket",
        terminal: ["done"],
      },
      result: z.strictObject({ complete: z.boolean() }),
      resolve: (event: z.output<typeof CHILD_TERMINAL_EVENT>) => ({ complete: event.complete }),
    })
    .build({ schema: z.strictObject({ complete: z.boolean() }), dependsOn: ["children-complete"],
      derive: ({ outputs }) => ({ complete: outputs["children-complete"].complete }) }),
});
