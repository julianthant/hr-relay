import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { readEmploymentTask } from "./tasks/read-employment.js";
import { readSignaturePlanTask } from "./tasks/read-signature-plan.js";
import { readSkippedSignatureTask } from "./tasks/read-skipped-signature.js";

export const oathSignatureStore = defineWorkflowStore("oath-signature", { readEmployment: readEmploymentTask, readSignaturePlan: readSignaturePlanTask,
  readSkippedSignature: readSkippedSignatureTask });
