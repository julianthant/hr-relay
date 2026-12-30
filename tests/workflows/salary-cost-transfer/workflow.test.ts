import { assertWorkflowStart } from "../../../src/backend/runs/start/preflight-scope.js";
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
it("holds live starts and reruns before preflight while admitting dry runs", () => {
  expect(() => assertWorkflowStart(descriptor, false, undefined)).toThrow(/Salary Cost Transfer requires a dry run/u);
  expect(() => assertWorkflowStart(descriptor, true, undefined)).not.toThrow();
});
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
it("describes the payroll selection hold in the compiled workflow summary", () => {
  expect(descriptor.summary).toBe("Dry Run checks Job Summary and observes UCPath payroll candidates for one position from the effective date through today."
    + " Payroll selection is held until Relay can verify stable payroll member IDs."
    + " Saving is blocked until Relay can independently verify the employee and draft.");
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
  const next = { ...selection.selectedRows[0], rowId: "member-other" };
  selection.payroll.rows.push(next);
  selection.selectedRows.push(next);
  selection.selectionDigest = sctSelectionDigest(selection.payroll);
  run.groups.push({ groupId: "B", members: [{ rowId: "member-other", payEndDate: next.payEndDate }] });
  validation.choices.push({ groupId: "B", label: "Apply Work-study" });
  const changed = SctSubmissionProof.parse(submission);
  changed.validation.run.groups[0].members[0].rowId = "member-other";
  changed.validation.run.groups[1].members[0].rowId = "member-earned";
  expect(() => assertSctProofTarget({ phase: "submit", validation }, SctSubmissionProof.parse(changed))).toThrow(/SCT_RECEIPT_MISMATCH/u);
});

it.each(["draft", "employee", "period", "choice", "approval", "comment", "extra", "extra member field"] as const)("rejects a stale or malformed %s inside the approved receipt", key => {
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
      run.groups[0].members[0].payEndDate = "10/10/2026";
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
    case "extra member field":
      Object.assign(run.groups[0].members[0], { extra: true });
      break;
  }
  expect(SubmitSct.output.safeParse({ receipt }).success).toBe(false);
  expect(SubmitSct.writeSafety.completion.proofSchema.safeParse(receipt).success).toBe(false);
});

it("matches each retained phase against the complete request before accepting a permanent key", () => {
  const submission = SctSubmissionProof.parse(SubmitSct.example.receipt);
  const { validation } = submission;
  const { run, comments, reasonCode } = validation;
  const { draft } = run;
  const { selection } = draft;
  const { expectedName } = selection;
  const changed = structuredClone(selection);
  changed.payroll.emplRecord = "9";
  changed.selectionDigest = sctSelectionDigest(changed.payroll);
  const otherDraft = { ...draft, selection: changed };
  const otherRun = { ...run, draft: otherDraft };
  const otherValidation = { ...validation, run: otherRun };
  const actions = descriptorRuntimeNodes(descriptor).filter(node => node.kind === "transaction");
  const cases = [
    [draft, { phase: "draft", selection }, { phase: "draft", selection: changed }],
    [run, { phase: "run", draft }, { phase: "run", draft: otherDraft }],
    [validation, { phase: "validate", run, comments, reasonCode }, { phase: "validate", run: otherRun, comments, reasonCode }],
    [submission, { phase: "submit", validation }, { phase: "submit", validation: otherValidation }],
  ] as const;
  expect(actions).toHaveLength(cases.length);
  for (const [index, [receipt, target, stale]] of cases.entries()) {
    const task = actions[index].commit.uses;
    const { matchesRetainedProof, idempotency } = task.writeSafety;
    if (!matchesRetainedProof) throw new Error("Missing transfer receipt check");
    const input = task.input.parse({ expectedName, target });
    const drift = task.input.parse({ expectedName, target: stale });
    expect(Reflect.apply(idempotency.key, undefined, [input])).toBe(Reflect.apply(idempotency.key, undefined, [drift]));
    const matches = (request: unknown): unknown => Reflect.apply(matchesRetainedProof, undefined, [request, receipt]);
    expect(matches(input)).toBe(true);
    expect(matches(drift)).toBe(false);
    expect(matches(task.input.parse({ target, expectedName: "Different" }))).toBe(false);
  }
});
