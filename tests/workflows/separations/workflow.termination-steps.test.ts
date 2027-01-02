import { expect, it } from "vitest";
import { compileWorkflow, workflowExplorerDeclaration } from "../../../src/workflow-kit/workflow-definition.js";
import { workflowProjections } from "../../../src/workflow-kit/workflow.js";
import { registration } from "../../../src/workflows/separations/index.js";

it("preserves the pending termination and UCPath transaction step contracts", () => {
  const { definition } = registration;
  const { descriptor } = compileWorkflow(definition);
  const { gates } = workflowProjections(descriptor);
  const declarations = workflowExplorerDeclaration(definition);
  const steps = descriptor.timeline.filter(({ key }) => key === "pending-termination" || key === "ucpath-transaction");

  expect(steps.map(({ key, nodes }) => ({
    key,
    nodeIds: nodes.map(({ id }) => id),
    entries: declarations.find((step) => step.key === key)?.entries.map(({ id, kind }) => ({ id, kind })),
    gates: gates.filter(({ nodeId }) => nodes.some(({ id }) => id === nodeId)),
    manualFieldKeys: descriptor.stepOmissions.find(({ step }) => step === key)?.form.fields.map(({ key: fieldKey }) => fieldKey),
  }))).toStrictEqual([
    {
      key: "pending-termination",
      nodeIds: ["pending-set", "clear-pending"],
      entries: [{ id: "pending-set", kind: "task" }, { id: "clear-pending", kind: "transaction" }],
      gates: [],
      manualFieldKeys: [],
    },
    {
      key: "ucpath-transaction",
      nodeIds: ["filing-job", "file-termination", "receipt"],
      entries: [{ id: "filing-job", kind: "task" }, { id: "file-termination", kind: "transaction" }, { id: "receipt", kind: "task" }],
      gates: [],
      manualFieldKeys: ["transactionNumber", "approvalStatus", "effectiveDate"],
    },
  ]);
});
