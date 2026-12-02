import { describe, expect, it } from "vitest";
import { IdentityApprovalResultSchema } from "../../../src/rules/separations/identity-approval.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { registration } from "../../../src/workflows/separations/index.js";

const { descriptor } = compileWorkflow(registration.definition);

describe("Separations identity steps", () => {
  it.each([
    {
      step: "identity-check",
      entries: [
        { id: "name-search", kind: "task" },
        { id: "subject", kind: "task" },
        { id: "job-summary", kind: "task" },
        { id: "employment", kind: "task" },
        { id: "department-option", kind: "task" },
      ],
      gates: [],
      manualFieldKeys: ["emplId", "emplRecord", "department", "payrollTitleCode", "payrollTitle"],
    },
    {
      step: "identity-review",
      entries: [
        { id: "comparison", kind: "task" },
        { id: "identity-approval", kind: "gate" },
        { id: "approval", kind: "task" },
      ],
      gates: [{
        id: "identity-approval",
        kind: "gate",
        dependsOn: ["comparison"],
        label: "Identity Approval",
        statusKey: "awaitingIdentityApproval",
        resolvedBy: "operator",
        when: { kind: "is-true", of: { from: "node", nodeId: "comparison", path: "approvalRequired" } },
        result: IdentityApprovalResultSchema,
      }],
      manualFieldKeys: ["emplId", "ucpathName"],
    },
  ])("preserves the compiled $step step contract", ({ step, entries, gates, manualFieldKeys }) => {
    const timeline = descriptor.timeline.find(({ key }) => key === step);
    const nodeIds = timeline?.nodes.map(({ id }) => id);
    const nodes = descriptorRuntimeNodes(descriptor).filter(({ id }) => nodeIds?.includes(id));
    const manual = descriptor.stepOmissions.find(omission => omission.step === step);

    expect(nodeIds).toEqual(entries.map(({ id }) => id));
    expect(nodes.map(({ id, kind }) => ({ id, kind }))).toEqual(entries);
    expect(nodes.filter(({ kind }) => kind === "gate")).toStrictEqual(gates);
    expect(manual?.form.fields.map(({ key }) => key)).toEqual(manualFieldKeys);
  });
});
