import { CatalogedError } from "../../../../models/failures/cataloged-error.js";
import { sharedCrmRows } from "../../../../rules/crm-doc-download/reference.js";
import type { z } from "zod";
import { CrmDownloadedPeopleSchema, CrmDocumentRecordsSchema } from "../../../../models/systems/crm/documents.js";
import { CrmDocDownloadInput } from "../../../../models/workflows/crm-doc-download/input.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { PERSON_LOOKUP_EXAMPLE_EID } from "../../../../models/workflows/person-lookup/input.js";
import { defineStep, inheritStepProof, reuseTask, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import { CrmReadIdocs } from "../../../../models/systems/crm/read-idocs.js";
import { buildSearchRecords } from "../search-records/step.js";
import type { buildReference } from "../reference/step.js";

export const CRM_DOCUMENT_READ_IDOCS_MANUAL: StepManualDeclaration = {
  form: { fields: [{ key: "pdfFileNames", label: "Downloaded PDF filenames", kind: "text" }] },
  produces: {},
  skips: ["document-pdfs"],
};

const group = Object.freeze({
  ...defineWorkflowStep({ key: "read-idocs", label: "Download CRM documents" }), system: "crm",
  operatorFields: [
    { label: "Employee ID", example: PERSON_LOOKUP_EXAMPLE_EID, sources: [{ nodeId: "document-pdfs", kind: "output", fieldPath: "people.identity.eid" }] },
    { label: "Available documents", sources: [{ nodeId: "document-pdfs", kind: "output", fieldPath: "people.totalDocuments" }] },
    { label: "Downloaded PDF", sources: [{ nodeId: "document-pdfs", kind: "output", fieldPath: "people.documents.fileName" }] },
  ],
  review: {
    pages: [
      {
        id: "crm-idocs",
        title: "CRM onboarding record",
        mode: "Read only",
        nodeIds: ["document-pdfs"],
        lines: [
          { id: "open-record", kind: "action", text: "Reopen and verify the selected CRM identity.", nodeIds: ["document-pdfs"] },
          { id: "download-pdfs", kind: "action", text: "Download the selected iDocs PDFs and retain verified bytes.", nodeIds: ["document-pdfs"] }
        ],
        fields: [
          {
            id: "employee-id",
            operatorField: "Employee ID",
            source: {
              origin: "CRM",
              detail: "Employee ID verified for this document set.",
              chain: [],
              read: { stepKey: "read-idocs", page: "CRM onboarding record", field: "Employee ID" }
            }
          },
          {
            id: "available-documents",
            operatorField: "Available documents",
            source: {
              origin: "CRM",
              detail: "Number of documents shown for the person.",
              chain: [],
              read: { stepKey: "read-idocs", page: "CRM onboarding record", field: "Available documents" }
            }
          },
          {
            id: "downloaded-pdf",
            operatorField: "Downloaded PDF",
            source: {
              origin: "CRM",
              detail: "Filename of each downloaded PDF.",
              chain: [],
              read: { stepKey: "read-idocs", page: "CRM onboarding record", field: "Downloaded PDF" }
            }
          }
        ]
      }
    ],
    branchLabels: []
  } as const,
} as const);

export function buildReadIdocs(author: WorkflowAuthor<typeof CrmDocDownloadInput>, search: ReturnType<typeof buildSearchRecords>, reference?: ReturnType<typeof buildReference>) {
  const call = reuseTask(group, { id: "document-pdfs", contract: CrmReadIdocs, replay: "checkpoint" },
    (input: z.output<typeof CrmDocumentRecordsSchema>) => input);
  const dependencies = reference === undefined ? [search.records] as const : [search.records, reference.rows, reference.choice] as const;
  const documents = author.task(call.identity, dependencies, ({ outputs }) => {
    const selected = reference === undefined ? undefined : outputs["document-row-choice"] ?? outputs["document-rows"];
    if (selected !== undefined && sharedCrmRows(selected).length) {
      throw new CatalogedError("CRM_DOCUMENT_REFERENCE_UNAVAILABLE", { disposition: "failed", retryable: false, wireText: "catalog" });
    }
    return call.bind({ input: outputs["document-records"] });
  });
  return { documents, steps: [[reference === undefined ? group : author.group(group, { manual: CRM_DOCUMENT_READ_IDOCS_MANUAL }), [documents]]] as const,
    result: author.result(CrmDownloadedPeopleSchema, [documents], ({ outputs }) => outputs["document-pdfs"]) };
}

export const crmDocumentReadIdocsDefinition = defineStep({
  group, build: buildReadIdocs,
  nodePurposes: [{ nodeId: "document-pdfs", purpose: "Reopen and verify each selected CRM identity, download its selected PDFs and retain verified bytes." }],
  proof: { id: "crm-doc-download-read-idocs", order: 23,
    build: (parent: WorkflowDefinition<typeof CrmDocDownloadInput>) => ({
      ...inheritStepProof(parent), code: "cdd", label: group.label, summary: "Proves identity-bound iDocs downloads and retained PDF artifacts for the batch.",
      steps: (author: WorkflowAuthor<typeof CrmDocDownloadInput>) => {
        const search = buildSearchRecords(author, false), downloaded = buildReadIdocs(author, search);
        return { steps: [...search.steps, ...downloaded.steps], result: downloaded.result };
      },
    }),
  },
});
