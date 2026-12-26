import { z } from "zod";
import { UcpathReadJobSummary } from "../../../../models/systems/ucpath/read-job-summary.js";
import { filingDate, filingJob } from "./filing-job.js";
import { UcpathCreateTermination } from "../../../../models/systems/ucpath/create-termination.js";
import {
  UcpathDeletePendingTerminations,
} from "../../../../models/systems/ucpath/delete-pending-terminations.js";
import {
  UcpathReadPendingTerminationSet,
} from "../../../../models/systems/ucpath/read-pending-termination-set.js";
import {
  UcpathStagePendingTerminationSweep,
} from "../../../../models/systems/ucpath/stage-pending-termination-sweep.js";
import { UcpathStageTermination } from "../../../../models/systems/ucpath/stage-termination.js";
import { KualiDocumentNumberSchema } from "../../../../models/ui/kuali-document-identity.js";
import {
  KualiEidFieldSchema,
  KualiOptionFieldSchema,
  KualiTransactionNumberSchema,
} from "../../../../models/ui/kuali-separation-document.js";
import { UcpathUsDateSchema } from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { defineCanonicalInput } from "../../../../models/workflow/canonical-input.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { VerifyIdentityApprovalOutputSchema } from "../../../../models/workflows/separations/verify-identity-approval.js";
import {
  SeparationsVerifyTerminationReceipt,
} from "../../../../models/workflows/separations/verify-termination-receipt.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import {
  IdentityEidSourceSchema,
  TERMINATION_RECEIPT_ACCEPTED_STATUSES,
  assertTerminationReceipt,
} from "../../../../rules/separations/index.js";
import type { WorkflowAuthor, WorkflowEntryScope } from "../../../../workflow-kit/workflow-definition.js";
import { defineStep, defineStepEntries } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import type { SeparationsCanonicalInput, SeparationsInput } from "../../workflow.js";
import type { buildIdentity, readJobs } from "../identity-check/step.js";
import type { buildTimecard } from "../kronos-timecard/step.js";
import type { buildExtraction } from "../kuali-extraction/step.js";
import { PENDING_TERMINATION_DISPLAY, UCPATH_TRANSACTION_DISPLAY } from "./display.js";
import { terminationProofBase, type TerminationProofSpec } from "./proof.js";
type Author = WorkflowAuthor<typeof SeparationsInput>;
type Extraction = ReturnType<typeof buildExtraction>;
type Jobs = ReturnType<typeof readJobs>;
type Timecard = ReturnType<typeof buildTimecard>;
type Identity = ReturnType<typeof buildIdentity>;
type Upstream = { extraction: Extraction, jobs: Jobs, timecard: Timecard, identity: Identity };

export const PENDING_TERMINATION_STEP = defineWorkflowStep({
  key: "pending-termination",
  label: "Pending terminations",
});

export const UCPATH_TRANSACTION_STEP = defineWorkflowStep({
  key: "ucpath-transaction",
  label: "UCPath transaction",
});

export const PENDING_SET_NODE = "pending-set";
export const SWEEP_NODE = "clear-pending";
export const TERMINATION_NODE = "file-termination";
export const RECEIPT_NODE = "receipt";

const pendingTerminationEntries = defineStepEntries(PENDING_TERMINATION_STEP);
const ucpathTransactionEntries = defineStepEntries(UCPATH_TRANSACTION_STEP);

export const pendingSetNode = pendingTerminationEntries.task(PENDING_SET_NODE, UcpathReadPendingTerminationSet, {
  label: "Read Exact Pending Set",
  replay: "checkpoint",
});

export const clearPendingNode = pendingTerminationEntries.transaction(SWEEP_NODE, {
  label: "Check Pending Terminations",
  prepare: UcpathStagePendingTerminationSweep,
  commit: UcpathDeletePendingTerminations,
  dryRun: "stop-after-prepare",
  probePolicy: "always",
  probeToFenceMaxMs: 90_000,
});

const filingJobNode = ucpathTransactionEntries.task("filing-job", UcpathReadJobSummary, {
  label: "Job on the termination date",
  replay: "always-rerun",
  when: { kind: "is-absent", of: { from: "node", nodeId: "employment", path: "positionNumber" } },
});

export const fileTerminationNode = ucpathTransactionEntries.transaction(TERMINATION_NODE, {
  label: "File Termination",
  prepare: UcpathStageTermination,
  commit: UcpathCreateTermination,
  dryRun: "stop-after-prepare",
  probePolicy: "always",
  probeToFenceMaxMs: 120_000,
});

const receiptNode = ucpathTransactionEntries.task(RECEIPT_NODE, SeparationsVerifyTerminationReceipt, {
  label: "Termination Receipt",
  replay: "always-rerun",
});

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
  skips: ["filing-job", TERMINATION_NODE],
  orderOnlyReaders: ["filing-presence"],
  skipsGatesAndTransactions: true,
  refine: (facts) => KualiTransactionNumberSchema.safeParse(facts["transactionNumber"]).success ? []
    : [{ field: "transactionNumber", message: "Enter T followed by 6–12 digits." }],
};

const TerminationInputShape = {
  documentNumber: KualiDocumentNumberSchema,
  employeeName: z.string().min(1),
  emplId: EidSchema,
  emplIdSource: IdentityEidSourceSchema,
  documentEid: KualiEidFieldSchema,
  terminationType: KualiOptionFieldSchema,
  observedTerminationTypeOptions: z.array(z.string().min(1)).min(1),
  emplRecord: z.string().min(1),
  effectiveDate: UcpathUsDateSchema,
  lastDateWorked: UcpathUsDateSchema,
  initiatorComments: z.string().min(1),
} as const;
export const SeparationsUcpathTerminationInput = z.strictObject(TerminationInputShape);
export const SeparationsUcpathTerminationCanonicalInput = defineCanonicalInput(
  SeparationsUcpathTerminationInput,
  z.strictObject(TerminationInputShape),
  [
    {
      documentNumber: "4510",
      employeeName: "Sampleworker, Casefixture",
      emplId: "10873698",
      emplIdSource: "document-eid",
      documentEid: { state: "present", value: "10873698" },
      terminationType: { state: "present", value: "Graduated/No longer a Student" },
      observedTerminationTypeOptions: ["- - -", "Graduated/No longer a Student"],
      emplRecord: "0",
      effectiveDate: "06/11/2026",
      lastDateWorked: "06/10/2026",
      initiatorComments: "Separation filed from Kuali RRSS document 4510.",
    },
  ],
);

function authorPendingSweep({ task, transaction }: Author, approval: Identity["approval"], employment: Jobs["employment"], dates: Timecard["dates"]) {
  const pendingSet = task(pendingSetNode, [approval], ({ outputs }) => ({
    emplId: outputs["approval"].approved.emplId,
    expectedName: outputs["approval"].approved.ucpathName,
  }));
  const dependencies = [approval, pendingSet, employment, dates] as const;
  const sweepTarget = ({ outputs }: WorkflowEntryScope<typeof SeparationsCanonicalInput, typeof dependencies>) => ({
    emplId: outputs["approval"].approved.emplId,
    expectedName: outputs["approval"].approved.ucpathName,
    observedSet: outputs[PENDING_SET_NODE],
    filing: {
      emplRecord: outputs["employment"].emplRecord,
      positionNumber: outputs["employment"].positionNumber,
      effectiveDate: outputs["dates"].terminationEffectiveDate,
      initiatorComments: outputs["dates"].terminationComments,
    },
  });
  const clearPending = transaction(clearPendingNode, dependencies, { prepareBind: sweepTarget, commitBind: sweepTarget });
  return { pendingSet, clearPending };
}

export function buildTermination(author: Author, { extraction, jobs, timecard, identity }: Upstream) {
  const { task, transaction, group } = author;
  const { terminationType } = extraction, { employment } = jobs, { dates } = timecard, { approval } = identity;
  const { pendingSet, clearPending } = authorPendingSweep(author, approval, employment, dates);
  const job = task(filingJobNode, [approval, employment, dates], ({ outputs }) => ({
    emplId: outputs["approval"].approved.emplId,
    asOf: filingDate(outputs["dates"].terminationEffectiveDate),
    forTermination: true as const,
  }));
  const terminationDependencies = [approval, terminationType, employment, dates, clearPending, job] as const;
  const terminationTarget = ({ outputs, asserted }: WorkflowEntryScope<typeof SeparationsCanonicalInput, typeof terminationDependencies>) => ({
    emplId: outputs["approval"].approved.emplId,
    expectedName: outputs["approval"].approved.ucpathName,
    emplRecord: outputs["employment"].emplRecord,
    ...(asserted?.includes("employment") === true
      ? filingJob(outputs["filing-job"], outputs["approval"].approved.emplId, outputs["employment"])
      : { positionNumber: outputs["employment"].positionNumber }),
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
    receipt, clearPending, fileTermination, job,
    steps: [
      [group(PENDING_TERMINATION_STEP, { ...PENDING_TERMINATION_DISPLAY, manual: PENDING_TERMINATION_OMISSION }), [pendingSet, clearPending]],
      [group(UCPATH_TRANSACTION_STEP, { ...UCPATH_TRANSACTION_DISPLAY, manual: UCPATH_TRANSACTION_OMISSION }), [job, fileTermination, receipt]],
    ] as const
  };
}

export const separationsUcpathTerminationDefinition = defineStep({
  group: UCPATH_TRANSACTION_STEP, build: buildTermination,
  proof: {
    id: "separations-ucpath-termination", order: 3, build: (): TerminationProofSpec => ({
      ...terminationProofBase({
        pendingStep: PENDING_TERMINATION_STEP,
        transactionStep: UCPATH_TRANSACTION_STEP,
        pendingSet: pendingSetNode,
        clearPending: clearPendingNode,
        fileTermination: fileTerminationNode,
      }),
      input: SeparationsUcpathTerminationInput,
      canonicalInput: SeparationsUcpathTerminationCanonicalInput,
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
