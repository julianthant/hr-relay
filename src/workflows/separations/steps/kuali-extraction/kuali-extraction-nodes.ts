import { KualiReadSeparationDocument } from "../../../../models/systems/kuali/read-separation-document.js";
import { KualiSearchSeparationAction } from "../../../../models/systems/kuali/search-separation-action.js";
import { SeparationsMatchTerminationType } from "../../../../models/workflows/separations/match-termination-type.js";
import { SeparationsReadSeparationPlan } from "../../../../models/workflows/separations/read-separation-plan.js";
import { defineStepEntries } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";

export const KUALI_EXTRACTION_STEP = defineWorkflowStep({
  key: "kuali-extraction",
  label: "Kuali extraction",
});

export const ACTION_NODE = "resolve-action";
export const DOCUMENT_NODE = "document";
export const PLAN_NODE = "plan";
export const TERMINATION_TYPE_NODE = "termination-type";

const kualiExtractionEntries = defineStepEntries(KUALI_EXTRACTION_STEP);

export const actionNode = kualiExtractionEntries.task(ACTION_NODE, KualiSearchSeparationAction, {
  label: "Kuali Action",
  replay: "checkpoint",
});

export const documentNode = kualiExtractionEntries.task(DOCUMENT_NODE, KualiReadSeparationDocument, {
  label: "Separation Document",
  replay: "checkpoint",
});

export const planNode = kualiExtractionEntries.task(PLAN_NODE, SeparationsReadSeparationPlan, {
  label: "Separation Plan",
  replay: "checkpoint",
});

export const terminationTypeNode = kualiExtractionEntries.task(TERMINATION_TYPE_NODE, SeparationsMatchTerminationType, {
  label: "Termination Type",
  replay: "checkpoint",
});
