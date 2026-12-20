import { SubmitSct } from "../../../src/models/systems/ucpath/save-sct-phase.js";
import { SctSubmissionProof } from "../../../src/models/ui/ucpath-salary-cost-transfer.js";
import { assertSctProofTarget } from "../../../src/rules/salary-cost-transfer/plan.js";
import { sctSelectionDigest } from "../../../src/rules/salary-cost-transfer/selection.js";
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
    expect(action.commit.uses.writeSafety).toMatchObject({ completion: { kind: "save-verify" }, idempotency: { repeat: "forbidden", recoveryAbsence: { kind: "unprovable" } } });
  }
});

it("admits only the matching phase and reconstructs the complete receipt from proof", () => {
  const actions = descriptorRuntimeNodes(descriptor).filter(node => node.kind === "transaction");
  for (const { commit: { uses } } of actions) {
    const completion = uses.writeSafety.completion;
    for (const { commit } of actions) {
      const output = commit.uses.output.parse(commit.uses.example);
      const proof: unknown = Reflect.apply(commit.uses.writeSafety.completion.proofFromOutput, undefined, [output]);
      expect(uses.output.safeParse(output).success).toBe(commit.uses.id === uses.id);
      expect(completion.proofSchema.safeParse(proof).success).toBe(commit.uses.id === uses.id);
      if (commit.uses.id === uses.id) {
        const present: unknown = Reflect.apply(completion.proofFromPresentProbe, undefined, [{ state: "present", proof }]);
        expect(present).toEqual(proof);
        expect(Reflect.apply(completion.outputFromProof, undefined, [present])).toEqual(output);
      }
    }
  }
});

it("refuses regrouping of two independently observed rows that share a period", () => {
  const submission = structuredClone(SubmitSct.example.receipt);
  const { validation } = submission;
  const { run } = validation;
  const { selection } = run.draft;
  const next = { ...selection.selectedRows[0], rowId: "8" };
  selection.payroll.rows.push(next);
  selection.selectedRows.push(next);
  selection.selectionDigest = sctSelectionDigest(selection.payroll);
  run.groups.push({ groupId: "B", rowIds: ["8"], dates: [next.payEndDate] });
  validation.choices.push({ groupId: "B", label: "Apply Work-study" });
  const changed = SctSubmissionProof.parse(submission);
  changed.validation.run.groups[0].rowIds = ["8"];
  changed.validation.run.groups[1].rowIds = ["7"];
  expect(() => assertSctProofTarget({ phase: "submit", validation }, SctSubmissionProof.parse(changed))).toThrow(/SCT_RECEIPT_MISMATCH/u);
});

it.each(["draft", "employee", "period", "choice", "approval", "comment", "extra"] as const)("rejects a stale or malformed %s inside the approved receipt", key => {
  const receipt = structuredClone(SubmitSct.example.receipt);
  const { run } = receipt.validation;
  switch (key) {
    case "draft":
      run.draft.draftId = "SCT900002";
      break;
    case "employee":
      run.draft.displayedName = "Different";
      break;
    case "period":
      run.groups[0].dates = ["10/10/2026"];
      break;
    case "choice":
      receipt.validation.choices[0].groupId = "B";
      break;
    case "approval":
      Object.assign(receipt, { approval: "Rejected" });
      break;
    case "comment":
      receipt.validation.comments = "Different";
      break;
    case "extra":
      Object.assign(run.draft, { extra: true });
      break;
  }
  expect(SubmitSct.output.safeParse({ receipt }).success).toBe(false);
  expect(SubmitSct.writeSafety.completion.proofSchema.safeParse(receipt).success).toBe(false);
});
