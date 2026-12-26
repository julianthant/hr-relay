import { z } from "zod";
import { UcpathReadJobSummary } from "../../../../models/systems/ucpath/read-job-summary.js";
import { ReadSctPayroll } from "../../../../models/systems/ucpath/read-sct-payroll.js";
import { StageSctPhase } from "../../../../models/systems/ucpath/stage-sct-phase.js";
import { SaveSctDraft, CreateSctRedistribution, SaveSctValidation, SubmitSct } from "../../../../models/systems/ucpath/save-sct-phase.js";
import { SctDraftProof, SctRunProof, SctValidationProof, SctSubmissionProof, SctSelection, type SctTarget } from "../../../../models/ui/ucpath-salary-cost-transfer.js";
import type { SalaryCostTransferInput } from "../../../../models/workflows/salary-cost-transfer/input.js";
import { ReadSelection } from "../../../../models/workflows/salary-cost-transfer/read-selection.js";
import { assertSctProofTarget, sctSelectionOf } from "../../../../rules/salary-cost-transfer/plan.js";
import { sctComment, sctGroupDates, validateSctGroups } from "../../../../rules/salary-cost-transfer/selection.js";
import { defineStep, defineStepEntries, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";

const group = { key: "transfer", label: "Salary Cost Transfer", system: "ucpath",
  description: "Select all eligible payroll rows. Saving is blocked. If a transfer is uncertain, inspect Review Salary Cost Transfer in UCPath. A blank form does not authorize another attempt.",
  review: {
    pages: [{
      id: "payroll", title: "Payroll Accounting Data", mode: "Read only", nodeIds: ["job", "payroll", "preview", "selection"],
      lines: [
        { id: "position", kind: "check", text: "Match one employment record to the position in Job Summary and the payroll lookup.", nodeIds: ["job", "payroll"] },
        { id: "rows", kind: "read", text: "Check all selected pay periods against the position and date range before Save.", nodeIds: ["preview", "selection"] },
      ],
      fields: [
        { id: "position", label: "Position number", inputField: "positionNumber", example: "00012345",
          source: { origin: "Start run", detail: "The eight-digit position from the transfer request.", chain: [] } },
        { id: "from", label: "From date", taskFields: [{ nodeId: "payroll", kind: "output", fieldPath: "fromDate" }],
          source: { origin: "UCPath", detail: "The first eligible earnings end date.", chain: [] } },
        { id: "through", label: "Thru date", taskFields: [{ nodeId: "payroll", kind: "output", fieldPath: "thruDate" }],
          source: { origin: "UCPath", detail: "The last eligible earnings end date.", chain: [] } },
      ],
    }],
    branches: [{ nodeId: "route", label: "Transfer mode", initial: "preview" }],
    branchLabels: [{ nodeId: "route", outcome: "preview", label: "Dry Run" }, { nodeId: "route", outcome: "live", label: "Live run" }],
    outcomes: [
      { nodeId: "route", value: "preview", then: "Stops after checking the payroll selection without saving a draft." },
      { nodeId: "route", value: "live", then: "Stops before Save because Relay cannot independently verify the employee or reopen the draft.", stops: true },
    ],
  },
  operatorFields: [
    { label: "Employee", visibility: "logs", sources: [{ nodeId: "job", kind: "output", fieldPath: "displayedName" }] },
    { label: "Employment record", visibility: "logs", sources: [{ nodeId: "payroll", kind: "output", fieldPath: "emplRecord" }] },
    { label: "Thru date", visibility: "logs", sources: [{ nodeId: "payroll", kind: "output", fieldPath: "thruDate" }] },
  ],
} as const;
const entries = defineStepEntries(group);
const transaction = { prepare: StageSctPhase, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 120_000 } as const;
const Result = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("selected"), transactionId: z.null(), selection: SctSelection }),
  z.strictObject({ state: z.literal("submitted"), transactionId: SctSubmissionProof.shape.transactionId, approval: z.literal("Pending") }),
]);
type Selection = z.output<typeof SctSelection>;
type Filed<T extends z.ZodType> = { output: z.output<T> };
function bind(target: z.output<typeof SctTarget>) { return { target, expectedName: sctSelectionOf(target).expectedName }; }
function draftTarget({ outputs }: { outputs: { selection: Selection } }) {
  return bind({ phase: "draft", selection: outputs.selection });
}
function runTarget(scope: { outputs: { selection: Selection; draft: Filed<typeof SaveSctDraft.output> } }) {
  const draft = SctDraftProof.parse(scope.outputs.draft.output.receipt);
  assertSctProofTarget(draftTarget(scope).target, draft);
  return bind({ phase: "run", draft });
}
function validationTarget(scope: Parameters<typeof runTarget>[0] & { outputs: { redistribute: Filed<typeof CreateSctRedistribution.output> } }) {
  const run = SctRunProof.parse(scope.outputs.redistribute.output.receipt);
  assertSctProofTarget(runTarget(scope).target, run);
  const groups = validateSctGroups(run.groups, run.draft.selection.selectedRows);
  return bind({ phase: "validate", run, comments: sctComment(sctGroupDates(groups)).comment, reasonCode: "Other (Specify in Comments)" });
}
function submissionTarget(scope: Parameters<typeof validationTarget>[0] & { outputs: { validate: Filed<typeof SaveSctValidation.output> } }) {
  const validation = SctValidationProof.parse(scope.outputs.validate.output.receipt);
  assertSctProofTarget(validationTarget(scope).target, validation);
  return bind({ phase: "submit", validation });
}

function build(author: WorkflowAuthor<typeof SalaryCostTransferInput>) {
  const job = author.task(entries.task("job", UcpathReadJobSummary, { replay: "always-rerun" }), [], ({ input }) => ({ emplId: input.emplId }));
  const payroll = author.task(entries.task("payroll", ReadSctPayroll, { replay: "always-rerun" }), [job], ({ input }) => input);
  const route = author.branch({ step: group, id: "route", label: "Stop before Save in Dry Run", cases: {
    preview: ["preview"], live: ["selection", "draft", "redistribute", "validate", "submit"],
  } }, [job, payroll], ({ dryRun }) => dryRun === undefined ? "live" : "preview");
  const preview = author.task(entries.task("preview", ReadSelection, { replay: "always-rerun" }), [job, payroll],
    ({ input, outputs }) => ({ request: input, job: outputs.job, payroll: outputs.payroll }));
  const selection = author.task(entries.task("selection", ReadSelection, { replay: "always-rerun" }), [job, payroll],
    ({ input, outputs }) => ({ request: input, job: outputs.job, payroll: outputs.payroll }));
  const draft = author.transaction(entries.transaction("draft", { ...transaction, commit: SaveSctDraft, label: "Save draft" }), [selection],
    { prepareBind: draftTarget, commitBind: draftTarget });
  const redistribute = author.transaction(entries.transaction("redistribute", { ...transaction, commit: CreateSctRedistribution, label: "Run redistribution" }), [selection, draft],
    { prepareBind: runTarget, commitBind: runTarget });
  const validate = author.transaction(entries.transaction("validate", { ...transaction, commit: SaveSctValidation, label: "Validate and Save all Work-study groups" }),
    [selection, draft, redistribute],
    { prepareBind: validationTarget, commitBind: validationTarget });
  const submit = author.transaction(entries.transaction("submit", { ...transaction, commit: SubmitSct, label: "Submit and verify pending approval" }), [selection, draft, redistribute, validate],
    { prepareBind: submissionTarget, commitBind: submissionTarget });
  return { steps: [[group, [job, payroll, route, preview, selection, draft, redistribute, validate, submit]]] as const,
    result: author.result(Result, [preview, selection, draft, redistribute, validate, submit], scope => {
      if (scope.outputs.preview !== undefined) return { state: "selected" as const, transactionId: null, selection: scope.outputs.preview };
      const receipt = SctSubmissionProof.parse(scope.outputs.submit.output.receipt);
      assertSctProofTarget(submissionTarget(scope).target, receipt);
      return { state: "submitted" as const, transactionId: receipt.transactionId, approval: receipt.approval };
    }) };
}
export const transferDefinition = defineStep({ group, build,
  proof: { id: "salary-cost-transfer-transfer", order: 77, build: (parent: WorkflowDefinition<typeof SalaryCostTransferInput>) => ({
    ...inheritStepProof(parent), code: "sct", label: "Salary Cost Transfer verification", summary: group.description, steps: build,
  }) },
});
