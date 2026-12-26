import { CrmDocDownloadCanonicalInput } from "../../models/workflows/crm-doc-download/input.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineStepProof } from "../../workflow-kit/workflow-definition.js";
import { crmDocDownloadWorkflow } from "./workflow.js";
import { crmDocumentSearchRecordsDefinition } from "./steps/search-records/step.js";
import { crmDocumentReferenceDefinition } from "./steps/reference/step.js";
import { crmDocumentReadIdocsDefinition } from "./steps/read-idocs/step.js";
import { crmDocumentPackageWorksheetsDefinition } from "./steps/package-worksheets/step.js";

export const registration = deepFreeze({
  definition: crmDocDownloadWorkflow,
  queueCapabilities: { failedStartPeople: (value: unknown) => CrmDocDownloadCanonicalInput.parse(value).people.map(person => person.value) },
  loadStore: async () => (await import("./task-registry.js")).crmDocDownloadStore,
  proofs: [defineStepProof(crmDocDownloadWorkflow, crmDocumentSearchRecordsDefinition), defineStepProof(crmDocDownloadWorkflow, crmDocumentReferenceDefinition),
    defineStepProof(crmDocDownloadWorkflow, crmDocumentReadIdocsDefinition), defineStepProof(crmDocDownloadWorkflow, crmDocumentPackageWorksheetsDefinition)],
} as const);
