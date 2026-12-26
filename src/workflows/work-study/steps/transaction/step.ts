import { z } from "zod";
import { UcpathStagePayPathWorkStudy } from "../../../../models/systems/ucpath/stage-paypath-work-study.js";
import { UcpathSubmitPayPathWorkStudy } from "../../../../models/systems/ucpath/submit-paypath-work-study.js";
import { OmittedStepResultArmSchema, type StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { WorkStudyInput } from "../../../../models/workflows/work-study/input.js";
import { WorkStudyReadTransactionPlan, type WorkStudyPlan } from "../../../../models/workflows/work-study/read-transaction-plan.js";
import { ReadWorkStudyAssignment, WorkStudyDateDecision, DATE_REVIEW, type Assignment } from "../../../../models/systems/ucpath/read-work-study-assignment.js";
import { ReadWorkStudyClockIn } from "../../../../models/systems/new-kronos/read-work-study-clock-in.js";
import { reviewedPlan, workStudyTarget } from "../../../../rules/work-study/plan.js";
import { WorkStudyResultSchema } from "../../../../models/workflows/work-study/result.js";
import { defineStep, defineStepEntries, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import { PAYPATH_POSITION_NODE } from "../../tasks/read-paypath-position.js";
import { TRANSACTION_PLAN_NODE } from "../../tasks/read-transaction-plan.js";
import { buildUcpathAuth } from "../ucpath-auth/step.js";

const PAGE = "PayPath Actions";
export const SAVE_NODE = "save-transaction";
const transactionManual: StepManualDeclaration = {
  form: { fields: [] },
  produces: {},
  skips: [TRANSACTION_PLAN_NODE, "active-status", DATE_REVIEW, "kronos-clock-in", SAVE_NODE],
  skipsGatesAndTransactions: true,
};

const planned = (label: string, fieldPath: string, example: string) =>
  ({ label, sources: [{ nodeId: TRANSACTION_PLAN_NODE, kind: "output", fieldPath }], example }) as const;
const plannedField = (id: string, operatorField: string, detail: string) =>
  ({ id, operatorField, source: { origin: "Work Study plan", detail, chain: [], read: { stepKey: "transaction", page: PAGE, field: operatorField } } }) as const;

export const TRANSACTION_STEP = Object.freeze({
  ...defineWorkflowStep({ key: "transaction", label: "Submit work-study transaction" }), system: "ucpath" as const,
  manual: transactionManual,
  description: "Verify active employment, review any PayPath date rejection and check the current Pacific month for a qualifying New Kronos In punch. Dry run stops before Save and Submit.",
  operatorFields: [
    planned("Effective date", "effectiveDate", "08/03/2026"),
    planned("Position change reason", "positionChangeReason", "JRL"),
    planned("Position pool", "positionPool", "F"),
    planned("Comments", "comments", "Updated pool id to F per work study award 08/03/2026"),
  ] as const,
  review: {
    pages: [{
      id: "paypath-position-data", title: PAGE, mode: "Fill form", nodeIds: [TRANSACTION_PLAN_NODE, "active-status", DATE_REVIEW, "kronos-clock-in", SAVE_NODE],
      lines: [
        { id: "plan-values", kind: "check", text: "Plan the effective date, reason JRL, pool F and the matching comments.", nodeIds: [TRANSACTION_PLAN_NODE] },
        { id: "active-job", kind: "check", text: "Match the active employment record and position in UCPath.", nodeIds: ["active-status"] },
        { id: "hire-date", kind: "action", text: "Review a verified hire date if PayPath rejects the requested date before submission.", nodeIds: [DATE_REVIEW] },
        { id: "clock-in", kind: "check", text: "Verify a New Kronos In punch this Pacific month on or after the hire and effective dates.", nodeIds: ["kronos-clock-in"] },
        { id: "check-existing", kind: "check", text: "Check UCPath for a work-study transaction already filed for this employee on the effective date.", nodeIds: [SAVE_NODE] },
        { id: "fill-paypath", kind: "action", text: "Fill Position Data, the Job Data comments and the Initiator's comments, and read every value back.", nodeIds: [SAVE_NODE] },
        { id: "save-and-submit", kind: "click", target: "Save and Submit", nodeIds: [SAVE_NODE], when: [{ "dry-run": ["false"], [SAVE_NODE]: ["saved", "unconfirmed"] }] },
      ],
      fields: [
        plannedField("effective-date", "Effective date", "The effective date typed for this run."),
        plannedField("position-change-reason", "Position change reason", "Always JRL for a work-study award."),
        plannedField("position-pool", "Position pool", "Always F for a work-study award."),
        plannedField("comments", "Comments", "Job Data and Initiator's comments naming the award date."),
      ],
    }],
    decisions: [
      { id: "date-source", label: "PayPath date check", reads: { nodeId: "active-status", fieldPath: "source" },
        nodeIds: ["active-status"], initial: "active-assignment", outcomes: [
          { value: "active-assignment", label: "Requested date accepted" },
          { value: "paypath-alert", label: "PayPath shows a later hire date" },
          { value: "job-history", label: "Job Summary confirms a later hire date" },
        ] },
      { id: DATE_REVIEW, label: "Review the verified hire date", reads: { nodeId: DATE_REVIEW, fieldPath: "decision" },
        nodeIds: [DATE_REVIEW], initial: "continue", when: [{ "date-source": ["paypath-alert", "job-history"] }],
        outcomes: [{ value: "continue", label: "Use verified hire date" }],
        cancellation: { label: "Cancel run", then: "Stops before filling and submitting the corrected transaction." } },
    ],
    branchLabels: [],
  } as const,
});

export const TransactionResultSchema = z.union([
  WorkStudyResultSchema,
  OmittedStepResultArmSchema.extend({ step: z.literal(TRANSACTION_STEP.key), plan: WorkStudyResultSchema.shape.plan.optional() }),
]);

const WORK_STUDY_DISPOSITION_STATE = { committed: "saved", "already-present": "already-filed" } as const;

const saveEntry = defineStepEntries(TRANSACTION_STEP).transaction(SAVE_NODE, {
  label: "Save and Submit the work-study transaction", prepare: UcpathStagePayPathWorkStudy, commit: UcpathSubmitPayPathWorkStudy,
  dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 120_000,
});

export function buildTransaction(author: WorkflowAuthor<typeof WorkStudyInput>, upstream: ReturnType<typeof buildUcpathAuth>) {
  const plan = author.task({ id: TRANSACTION_PLAN_NODE, label: "Plan work-study transaction", contract: WorkStudyReadTransactionPlan, replay: "always-rerun", step: TRANSACTION_STEP },
    [upstream.read], ({ input, outputs }) => ({ input, read: outputs[PAYPATH_POSITION_NODE] }));
  const job = author.task({ id: "active-status", label: "Verify active employment and PayPath date", contract: ReadWorkStudyAssignment,
    replay: "always-rerun", step: TRANSACTION_STEP }, [plan], ({ outputs, dryRun }) => ({ ...workStudyTarget(outputs[TRANSACTION_PLAN_NODE]), preview: dryRun !== undefined }));
  const approval = author.gate({ id: DATE_REVIEW, label: "Review the verified hire date", result: WorkStudyDateDecision, step: TRANSACTION_STEP,
    when: { kind: "is-true", of: { from: "node", nodeId: "active-status", path: "correction" } } }, [job]);
  const clockIn = author.task({ id: "kronos-clock-in", label: "Verify a current-month New Kronos In punch", contract: ReadWorkStudyClockIn,
    replay: "always-rerun", step: TRANSACTION_STEP }, [job, approval], ({ outputs }) => ({
      assignment: outputs["active-status"], ...(outputs[DATE_REVIEW] === undefined ? {} : { approval: outputs[DATE_REVIEW] }),
    }));
  const target = ({ outputs }: { outputs: { [TRANSACTION_PLAN_NODE]: WorkStudyPlan; "active-status": Assignment; "kronos-clock-in": { rangeEnd: string } } }) => {
    const assignment = outputs["active-status"];
    return { ...workStudyTarget(reviewedPlan(outputs[TRANSACTION_PLAN_NODE], assignment)), emplRecord: assignment.emplRecord,
      verifiedOn: outputs["kronos-clock-in"].rangeEnd, ...(assignment.correction ? { originalDate: assignment.requestedDate } : {}) };
  };
  const save = author.transaction(saveEntry, [plan, job, clockIn], { prepareBind: target, commitBind: target });
  return { plan, steps: [[TRANSACTION_STEP, [plan, job, approval, clockIn, save]]] as const,
    result: author.result(TransactionResultSchema, [plan, job, save], ({ outputs }): z.input<typeof TransactionResultSchema> => {
      const filed = outputs[SAVE_NODE];
      return filed === undefined ? { state: "omitted", step: TRANSACTION_STEP.key } : {
        state: WORK_STUDY_DISPOSITION_STATE[filed.disposition],
        plan: reviewedPlan(outputs[TRANSACTION_PLAN_NODE], outputs["active-status"]), receipt: filed.output.receipt,
      };
    }) };
}

export const workStudyTransactionDefinition = defineStep({
  group: TRANSACTION_STEP, build: buildTransaction,
  proof: { id: "work-study-transaction", order: 33,
    build: (parent: WorkflowDefinition<typeof WorkStudyInput>) => ({ ...inheritStepProof(parent), code: "wst",
      label: "Work Study transaction", summary: "Reads PayPath for one employee, plans the work-study transaction and files it through Save and Submit.",
      steps: (author: WorkflowAuthor<typeof WorkStudyInput>) => {
        const read = buildUcpathAuth(author), built = buildTransaction(author, read);
        return { steps: [...read.steps, ...built.steps], result: built.result };
      },
    }),
  },
});
