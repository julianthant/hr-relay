import { UcpathCreateTermination } from "../../../../models/systems/ucpath/create-termination.js";
import { DRY_RUN_TRANSACTION_NUMBER } from "../../../../models/workflow/dry-run.js";
import type { DryRunBinding } from "../../../../models/workflow/dry-run.js";
import { SeparationsProtectedInputBindingsSchema } from "../../../../models/write-safety/protected-input.js";
import { NodeIdSchema } from "../../../../rules/identity/ids.js";
import { buildFinalizationComments } from "../../../../rules/separations/separation-dates.js";
import type { WorkflowAuthor, WorkflowEntryScope } from "../../../../workflow-kit/workflow-definition.js";
import type { SeparationsCanonicalInput, SeparationsInput } from "../../workflow.js";
import type { buildIdentity, readJobs } from "../identity-check/step.js";
import type { buildTimecard } from "../kronos-timecard/step.js";
import type { buildExtraction } from "../kuali-extraction/step.js";
import { filingDate, filingJob } from "../../../../rules/separations/index.js";
import type { buildTermination } from "../ucpath-transaction/step.js";
import { KUALI_FINALIZATION_DISPLAY } from "./kuali-finalization-display.js";
import {
  FILING_PRESENCE_NODE,
  KUALI_FINALIZATION_OMISSION,
  KUALI_FINALIZATION_STEP,
  filingPresenceNode,
  receiptJobNode,
  finalizeKualiNode,
} from "./kuali-finalization-nodes.js";

type Author = WorkflowAuthor<typeof SeparationsInput>;
type Extraction = ReturnType<typeof buildExtraction>;
type Jobs = ReturnType<typeof readJobs>;
type Timecard = ReturnType<typeof buildTimecard>;
type Identity = ReturnType<typeof buildIdentity>;
type Termination = ReturnType<typeof buildTermination>;
type FilingPresence = ReturnType<typeof filingPresenceEntry>["filingPresence"];
type FinalizationDependencies = readonly [
  Identity["approval"],
  Extraction["action"],
  Extraction["document"],
  Extraction["plan"],
  Jobs["employment"],
  Jobs["departmentOption"],
  Timecard["dates"],
  Termination["receipt"],
  FilingPresence,
];
type FinalizationScope = WorkflowEntryScope<typeof SeparationsCanonicalInput, FinalizationDependencies>;
type FinalizationBuildInputs = Readonly<{
  extraction: Extraction;
  jobs: Jobs;
  timecard: Timecard;
  identity: Identity;
  termination: Termination;
}>;

function existingComments(comments: { state: "present"; value: string } | { state: "absent" }): string {
  return comments.state === "present" ? comments.value : "";
}

function filingPresenceEntry({ task }: Author, { receipt, job }: Termination, employment: Jobs["employment"], dates: Timecard["dates"]) {
  const receiptJob = task(receiptJobNode, [receipt], ({ outputs }) => ({
    emplId: outputs["receipt"].emplId,
    asOf: filingDate(outputs["receipt"].effectiveDate),
    forTermination: true as const,
  }));
  const filingPresence = task(filingPresenceNode, [receipt, employment, dates, job, receiptJob], ({ outputs, asserted }) => ({
    ...outputs["receipt"],
    expectedEmplRecord: outputs["employment"].emplRecord,
    positionNumber: asserted?.includes("employment") === true
      ? filingJob(asserted.includes("receipt") ? outputs["receipt-job"] : outputs["filing-job"], outputs["receipt"].emplId, outputs["employment"])?.positionNumber
      : outputs["employment"].positionNumber,
    initiatorComments: outputs["dates"].terminationComments,
  }));
  return { receiptJob, filingPresence };
}

function finalizationTarget({ input, outputs, protectedInputBindings }: FinalizationScope, transactionNumber: string) {
  return {
    ...(protectedInputBindings === undefined ? {} : { protectedBindings: SeparationsProtectedInputBindingsSchema.parse(protectedInputBindings) }),
    actionId: outputs["resolve-action"].actionId,
    documentNumber: input.documentNumber,
    emplId: outputs["approval"].approved.emplId,
    variables: {
      department: outputs["department-option"].option,
      payrollTitleCode: outputs["employment"].payrollTitleCode,
      payrollTitle: outputs["employment"].payrollTitle,
      timekeeperName: input.timekeeperName,
      lastDayWorked: outputs["dates"].lastDayWorked,
      separationDate: outputs["dates"].separationDate,
      terminationEffectiveDate: outputs["dates"].terminationEffectiveDate,
      transactionNumber,
      timekeeperComments: buildFinalizationComments({
        existingComments: existingComments(outputs["document"].timekeeper.comments),
        dateChangeComments: outputs["dates"].dateChangeComments,
        documentNumber: input.documentNumber,
        transactionNumber,
        initials: input.timekeeperInitials,
        asOfDate: outputs["plan"].asOfDate,
      }),
      observedExistingComments: existingComments(outputs["document"].timekeeper.comments),
    },
  };
}

function finalizationPreview(scope: FinalizationScope): DryRunBinding | undefined {
  const source = scope.dryRun?.transactions.find(step => step.nodeId === "file-termination");
  if (source === undefined) return undefined;
  if (source.preview.outcome.state === "would-prepare") {
    const value = finalizationTarget(scope, DRY_RUN_TRANSACTION_NUMBER);
    return {
      prepare: value, commit: value, samples: [{
        label: "dry-run sample", sourceNodeId: NodeIdSchema.parse("file-termination"),
        field: "UCPath transaction number", value: DRY_RUN_TRANSACTION_NUMBER
      }]
    };
  }
  const probe = source.preview.probe;
  if (probe.state !== "present" && probe.state !== "durable-intent") return undefined;
  const observed = UcpathCreateTermination.output.parse(probe.output.value);
  const value = finalizationTarget(scope, observed.receipt.transactionId);
  return { prepare: value, commit: value, samples: [] };
}

export function buildFinalization(author: Author, { extraction, jobs, timecard, identity, termination }: FinalizationBuildInputs) {
  const { transaction, group } = author;
  const { action, document, plan } = extraction, { employment, departmentOption } = jobs;
  const { dates } = timecard, { approval } = identity, { receipt } = termination;
  const { receiptJob, filingPresence } = filingPresenceEntry(author, termination, employment, dates);
  const dependencies: FinalizationDependencies = [approval, action, document, plan, employment, departmentOption, dates, receipt, filingPresence];
  const finalizeKuali = transaction(finalizeKualiNode, dependencies, {
    prepareBind: scope => finalizationTarget(scope, scope.outputs[FILING_PRESENCE_NODE].transactionId),
    commitBind: scope => finalizationTarget(scope, scope.outputs[FILING_PRESENCE_NODE].transactionId),
    previewBind: finalizationPreview,
  });
  return { finalizeKuali, steps: [[group(KUALI_FINALIZATION_STEP, { ...KUALI_FINALIZATION_DISPLAY, manual: KUALI_FINALIZATION_OMISSION }), [receiptJob, filingPresence, finalizeKuali]]] as const };
}
