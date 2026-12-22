import { OnbaseLookupInput, OnbaseLookupResult } from "../../../../models/systems/onbase/read-documents.js";
import { ONBASE_EXAMPLE_INPUT } from "../../../../models/systems/onbase/import-document.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import { readOnbaseDocuments } from "../../tasks/read-documents.js";

const retrievalSource = { origin: "OnBase Document Retrieval", detail: "The result of the saved-document search.", chain: [] };

const group = {
  ...defineWorkflowStep({ key: "lookup", label: "Search Emergency Contact documents" }),
  system: "onbase",
  description: "Search OnBase by employee ID and Emergency Contact document type. Presence mode does not filter Document Name. " +
    "Exact-page mode also requires Document Name EMERGENCY CONTACT INFORMATION and compares page bytes when a page digest is supplied.",
  operatorFields: [
    { label: "Comparison mode", sources: [{ nodeId: "lookup", kind: "output", fieldPath: "comparisonMode" }] },
    { label: "Outcome", sources: [{ nodeId: "lookup", kind: "output", fieldPath: "state" }] },
    { label: "Proof unavailable reason", example: "Shown when the search cannot confirm a result", sources: [{ nodeId: "lookup", kind: "output", fieldPath: "reason" }] },
    { label: "Matching documents", sources: [{ nodeId: "lookup", kind: "output", fieldPath: "matches" }] },
  ],
  review: {
    pages: [{
      id: "document-retrieval",
      title: "Document Retrieval",
      mode: "Read only",
      nodeIds: ["lookup"],
      lines: [
        { id: "search", kind: "action", text: "Searches by employee ID and Emergency Contact document type.", nodeIds: ["lookup"] },
        { id: "compare", kind: "read", text: "With a page digest, also checks Document Name and compares the retrieved PDF bytes.", nodeIds: ["lookup"] },
      ],
      fields: [
        {
          id: "employee-id", label: "Employee ID", inputField: "emplId", example: ONBASE_EXAMPLE_INPUT.ucpathId,
          source: { origin: "Run input", detail: "The employee ID entered or read from a mapped roster row.", chain: [] },
        },
        {
          id: "comparison-mode", operatorField: "Comparison mode",
          source: { origin: "Run input", detail: "Exact page when a page digest is supplied. Otherwise document presence.", chain: [] },
        },
        { id: "outcome", operatorField: "Outcome", source: retrievalSource },
        { id: "unavailable-reason", operatorField: "Proof unavailable reason", source: retrievalSource },
        { id: "matching-documents", operatorField: "Matching documents", source: retrievalSource },
      ],
    }],
    branchLabels: [],
  },
} as const;

function build(author: WorkflowAuthor<typeof OnbaseLookupInput>) {
  const task = readOnbaseDocuments(group);
  const read = author.task(task.identity, [], task.bind);
  return { steps: [[group, [read]]] as const, result: author.result(OnbaseLookupResult, [read], ({ outputs }) => OnbaseLookupResult.parse(outputs.lookup)) };
}

export const onbaseLookupStep = defineStep({
  group, build,
  proof: { id: "onbase-lookup-lookup", order: 50,
    build: (parent: WorkflowDefinition<typeof OnbaseLookupInput>) => ({
      ...inheritStepProof(parent), code: "olp", label: "OnBase lookup proof",
      summary: "Search by employee and document type, then compare exact PDF bytes when a digest is supplied.",
      steps: build,
    }),
  },
});
