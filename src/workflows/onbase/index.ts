import { emergencyContactPageLabel } from "../../models/dashboard/daily-records.js";
import { OnbaseCommitImport } from "../../models/systems/onbase/upload-import.js";
import { OnbaseWorkflowCanonicalInputSchema } from "../../models/workflows/onbase/input.js";
import type { WorkflowRecordsDeclaration } from "../../workflow-kit/records-declaration.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { onbaseSourcePageDefinition } from "./steps/source-page/step.js";
import { onbaseImportDocumentDefinition } from "./steps/import-document/step.js";
import { onbaseWorkflow } from "./workflow.js";

const records: WorkflowRecordsDeclaration = {
  subject: (run, _result, _checkpoint, verifiedIdentity) => {
    const filing = OnbaseWorkflowCanonicalInputSchema.safeParse(run.input.parsed.value);
    if (!filing.success) return { unavailableReason: "older-evidence-format" };
    const verified = verifiedIdentity(filing.data.ucpathId);
    return { eid: verified ? filing.data.ucpathId : undefined, name: filing.data.referenceName,
      document: emergencyContactPageLabel(filing.data.sourcePage), unavailableReason: verified ? undefined : "identity-not-verified" };
  },
  upload: { taskId: OnbaseCommitImport.id, system: "onbase", ownsSystem: true },
};

export const registration = deepFreeze({
  records,
  definition: onbaseWorkflow,
  loadStore: async () => (await import("./task-registry.js")).onbaseWorkflowStore,
  proofs: [
    defineStepProof(onbaseWorkflow, onbaseSourcePageDefinition),
    { ...defineStepProof(onbaseWorkflow, onbaseImportDocumentDefinition), records },
  ],
} as const);
