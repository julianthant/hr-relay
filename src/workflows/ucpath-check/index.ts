import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { ucpathCheckEmergencyContacts } from "./steps/emergency-contacts/step.js";
import { ucpathCheckJobRow } from "./steps/job-row/step.js";
import { ucpathCheckTransaction } from "./steps/transaction/step.js";
import { ucpathCheckStore } from "./task-registry.js";
import { ucpathCheckWorkflow } from "./workflow.js";

export const registration = deepFreeze({
  definition: ucpathCheckWorkflow,
  store: ucpathCheckStore,
  proofs: [
    defineStepProof(ucpathCheckWorkflow, ucpathCheckJobRow),
    defineStepProof(ucpathCheckWorkflow, ucpathCheckTransaction),
    defineStepProof(ucpathCheckWorkflow, ucpathCheckEmergencyContacts),
  ],
} as const);
