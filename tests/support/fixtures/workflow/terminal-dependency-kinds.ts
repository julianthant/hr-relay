import { z } from "zod";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { DelegationEdgeIdSchema, FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { FixtureChildWorkflow, FixtureReadReceipt, fixtureChildItemId } from "../descriptor-fixtures.js";
import { HASH_A } from "../phase1c-contract-fixtures.js";

export const inputSchema = FixtureReadReceipt.input;
export const input = inputSchema.parse({ eid: "10800000" });
export const edgeId = DelegationEdgeIdSchema.parse("notify-child");
export const policy = { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" } as const;
export const childInput = { eid: input.eid, note: "Fixture" };
export const approvalSchema = z.strictObject({ approved: z.boolean() });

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
export const descriptor = defineWorkflowDescriptor({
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
