import { UcpathReadJobSummary } from "../../../../models/systems/ucpath/read-job-summary.js";
import { KualiSaveSeparationFinalization } from "../../../../models/systems/kuali/save-separation-finalization.js";
import { KualiStageSeparationFinalization } from "../../../../models/systems/kuali/stage-separation-finalization.js";
import { UcpathVerifyTerminationFilingPresent } from "../../../../models/systems/ucpath/verify-termination-filing-present.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { defineStepEntries } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";

export const KUALI_FINALIZATION_STEP = defineWorkflowStep({
  key: "kuali-finalization",
  label: "Kuali finalization",
});

export const FILING_PRESENCE_NODE = "filing-presence";
export const FINALIZE_NODE = "finalize-kuali";

const kualiFinalizationEntries = defineStepEntries(KUALI_FINALIZATION_STEP);

export const receiptJobNode = kualiFinalizationEntries.task("receipt-job", UcpathReadJobSummary, {
  label: "Job on the manual receipt date",
  replay: "always-rerun",
  when: { kind: "equals", of: { from: "node", nodeId: "receipt", path: "disposition" }, value: "operator-asserted" },
});

export const filingPresenceNode = kualiFinalizationEntries.task(
  FILING_PRESENCE_NODE,
  UcpathVerifyTerminationFilingPresent,
  { label: "Verify Current UCPath Filing", replay: "always-rerun" },
);

export const finalizeKualiNode = kualiFinalizationEntries.transaction(FINALIZE_NODE, {
  label: "Finalize Kuali Document",
  prepare: KualiStageSeparationFinalization,
  commit: KualiSaveSeparationFinalization,
  dryRun: "stop-after-prepare",
  probePolicy: "always",
  probeToFenceMaxMs: 45_000,
});

export const KUALI_FINALIZATION_OMISSION: StepManualDeclaration = {
  form: { fields: [] },
  produces: {},
  skips: ["receipt-job", FILING_PRESENCE_NODE, FINALIZE_NODE],
  skipsGatesAndTransactions: true,
};
