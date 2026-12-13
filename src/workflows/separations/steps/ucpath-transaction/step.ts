import { z } from "zod";
import { KualiTransactionNumberSchema } from "../../../../models/ui/kuali-separation-document.js";
import { UcpathUsDateSchema } from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { VerifyIdentityApprovalOutputSchema } from "../../../../models/workflows/separations/verify-identity-approval.js";
import { TERMINATION_RECEIPT_ACCEPTED_STATUSES, assertTerminationReceipt } from "../../../../rules/separations/index.js";
import type { WorkflowAuthor, WorkflowEntryScope } from "../../../../workflow-kit/workflow-definition.js";
import { defineStep } from "../../../../workflow-kit/workflow-definition.js";
import type { SeparationsCanonicalInput, SeparationsInput } from "../../workflow.js";
import type { buildIdentity, readJobs } from "../identity-check/step.js";
import type { buildTimecard } from "../kronos-timecard/step.js";
import type { buildExtraction } from "../kuali-extraction/step.js";
import { PENDING_TERMINATION_DISPLAY, UCPATH_TRANSACTION_DISPLAY } from "./display.js";
import {
  PENDING_SET_NODE,
  PENDING_TERMINATION_STEP,
  RECEIPT_NODE,
  SWEEP_NODE,
  TERMINATION_NODE,
  UCPATH_TRANSACTION_STEP,
  clearPendingNode,
  fileTerminationNode,
  pendingSetNode,
  receiptNode,
} from "./nodes.js";
import { terminationProofBase, type TerminationProofSpec } from "./proof.js";

export {
  PENDING_TERMINATION_STEP,
  RECEIPT_NODE,
  SWEEP_NODE,
  TERMINATION_NODE,
  UCPATH_TRANSACTION_STEP,
} from "./nodes.js";

type Author = WorkflowAuthor<typeof SeparationsInput>;
type Extraction = ReturnType<typeof buildExtraction>;
type Jobs = ReturnType<typeof readJobs>;
type Timecard = ReturnType<typeof buildTimecard>;
type Identity = ReturnType<typeof buildIdentity>;
type Upstream = Readonly<{ extraction: Extraction; jobs: Jobs; timecard: Timecard; identity: Identity }>;

export const PENDING_TERMINATION_OMISSION: StepManualDeclaration = {
  form: { fields: [] },
  produces: {},
  skips: [PENDING_SET_NODE, SWEEP_NODE],
  skipsGatesAndTransactions: true,
  orderOnlyReaders: [TERMINATION_NODE],
};

const UcpathTransactionFactsSchema = z.strictObject({
  transactionNumber: KualiTransactionNumberSchema,
  approvalStatus: z.enum(TERMINATION_RECEIPT_ACCEPTED_STATUSES),
  effectiveDate: UcpathUsDateSchema,
});

export const UCPATH_TRANSACTION_OMISSION: StepManualDeclaration = {
  form: {
    fields: [
      { key: "transactionNumber", label: "Transaction number", kind: "text", help: "T followed by 6–12 digits." },
      {
        key: "approvalStatus", label: "Status", kind: "enum", replaces: { nodeId: RECEIPT_NODE, path: "approvalStatus" },
        values: [...TERMINATION_RECEIPT_ACCEPTED_STATUSES],
      },
      { key: "effectiveDate", label: "Effective date", kind: "us-date", replaces: { nodeId: RECEIPT_NODE, path: "effectiveDate" } },
    ],
  },
  produces: {
    [RECEIPT_NODE]: ({ facts, scope }) => {
      const typed = UcpathTransactionFactsSchema.parse(facts);
      const approval = VerifyIdentityApprovalOutputSchema.parse(scope.outputs["approval"]);
      return assertTerminationReceipt({
        transactionNumber: typed.transactionNumber,
        approvalStatus: typed.approvalStatus,
        approvedEmplId: approval.approved.emplId,
        approvedName: approval.approved.ucpathName,
        effectiveDate: typed.effectiveDate,
      });
    },
  },
  skips: [TERMINATION_NODE],
  skipsGatesAndTransactions: true,
  refine: (facts) => KualiTransactionNumberSchema.safeParse(facts["transactionNumber"]).success ? []
    : [{ field: "transactionNumber", message: "Enter T followed by 6–12 digits." }],
};

function authorPendingSweep({ task, transaction }: Author, approval: Identity["approval"]) {
  const pendingSet = task(pendingSetNode, [approval], ({ outputs }) => ({
    emplId: outputs["approval"].approved.emplId,
    expectedName: outputs["approval"].approved.ucpathName,
  }));
  const clearPending = transaction(clearPendingNode, [approval, pendingSet], {
    prepareBind: ({ outputs }) => ({
      emplId: outputs["approval"].approved.emplId,
      expectedName: outputs["approval"].approved.ucpathName,
      observedSet: outputs[PENDING_SET_NODE],
    }),
    commitBind: ({ outputs }) => ({
      emplId: outputs["approval"].approved.emplId,
      expectedName: outputs["approval"].approved.ucpathName,
      observedSet: outputs[PENDING_SET_NODE],
    }),
  });
  return { pendingSet, clearPending };
}

export function buildTermination(author: Author, { extraction, jobs, timecard, identity }: Upstream) {
  const { task, transaction, group } = author;
  const { terminationType } = extraction, { employment } = jobs, { dates } = timecard, { approval } = identity;
  const { pendingSet, clearPending } = authorPendingSweep(author, approval);
  const terminationDependencies = [approval, terminationType, employment, dates, clearPending] as const;
  const terminationTarget = ({ outputs }: WorkflowEntryScope<typeof SeparationsCanonicalInput, typeof terminationDependencies>) => ({
    emplId: outputs["approval"].approved.emplId,
    expectedName: outputs["approval"].approved.ucpathName,
    emplRecord: outputs["employment"].emplRecord,
    effectiveDate: outputs["dates"].terminationEffectiveDate,
    template: outputs["termination-type"].template,
    reasonCode: outputs["termination-type"].reasonCode,
    lastDateWorked: outputs["dates"].lastDayWorked,
    initiatorComments: outputs["dates"].terminationComments,
  });
  const fileTermination = transaction(fileTerminationNode, terminationDependencies, {
    prepareBind: terminationTarget,
    commitBind: terminationTarget,
    previewBind: scope => ({ prepare: terminationTarget(scope), commit: terminationTarget(scope), samples: [] }),
  });
  const receipt = task(receiptNode, [approval, dates, fileTermination], ({ outputs }) => ({
    proof: outputs[TERMINATION_NODE].output.receipt,
    disposition: outputs[TERMINATION_NODE].disposition,
    approvedEmplId: outputs["approval"].approved.emplId,
    expectedEffectiveDate: outputs["dates"].terminationEffectiveDate,
  }));
  return {
    receipt, clearPending, fileTermination,
    steps: [
      [group(PENDING_TERMINATION_STEP, { ...PENDING_TERMINATION_DISPLAY, manual: PENDING_TERMINATION_OMISSION }), [pendingSet, clearPending]],
      [group(UCPATH_TRANSACTION_STEP, { ...UCPATH_TRANSACTION_DISPLAY, manual: UCPATH_TRANSACTION_OMISSION }), [fileTermination, receipt]],
    ] as const
  };
}

export const separationsUcpathTerminationDefinition = defineStep({
  group: UCPATH_TRANSACTION_STEP, build: buildTermination,
  proof: {
    id: "separations-ucpath-termination", order: 3, build: (): TerminationProofSpec => ({
      ...terminationProofBase(),
      identity: {
        matchKey: (input) => `separations-ucpath-termination:${input.emplId}:${input.effectiveDate}`,
      },
      presentation: {
        title: (input) => `${input.employeeName} (${input.emplId})`,
        subtitle: (input) => `Termination effective ${input.effectiveDate}`,
      },
    }),
  },
});
