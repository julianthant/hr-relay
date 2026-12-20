import { expect, it } from "vitest";
import { parseInputRunText, toRawSubmission } from "../../../src/models/workflow/ingress.js";
import { SalaryCostTransferInput, SCT_INPUT_EXAMPLE } from "../../../src/models/workflows/salary-cost-transfer/input.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { workflowDryRunSupport, descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { salaryCostTransferWorkflow } from "../../../src/workflows/salary-cost-transfer/workflow.js";

const { descriptor } = compileWorkflow(salaryCostTransferWorkflow);
it("parses each dashboard triple once and keeps leading zeroes", () => {
  const surface = descriptor.surfaces.inputRun;
  if (!surface) throw new Error("Missing Salary Cost Transfer surface");
  const entries = parseInputRunText(surface.parser, "10000001 09/13/2026 00012345, 10000002 02/29/2024 00000001");
  expect(entries.map(entry => SalaryCostTransferInput.parse(toRawSubmission(entry)))).toEqual([
    SCT_INPUT_EXAMPLE, { emplId: "10000002", effectiveDate: "2024-02-29", positionNumber: "00000001" },
  ]);
});
it.each(["10000001 02/29/2025 00012345", "20000001 09/13/2026 00012345", "10000001 09/13/2026 12345", "10000001 09/13/2026 00012345 extra"])("rejects malformed transfer %s", emplId => {
  expect(SalaryCostTransferInput.safeParse({ emplId }).success).toBe(false);
});
it("exposes Dry Run and four distinct nonrepeatable actions with independent verification", () => {
  expect(workflowDryRunSupport(descriptor).state).toBe("supported");
  const actions = descriptorRuntimeNodes(descriptor).filter(node => node.kind === "transaction");
  expect(actions.map(node => node.commit.uses.id)).toEqual(["ucpath/save-sct-draft", "ucpath/create-sct-redistribution", "ucpath/save-sct-validation", "ucpath/submit-sct"]);
  for (const action of actions) {
    expect(action.commit.uses.writeSafety).toMatchObject({ completion: { kind: "save-verify" }, idempotency: { repeat: "forbidden", recoveryAbsence: { kind: "operator-only" } } });
  }
});
