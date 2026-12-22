import { OnbaseLookupInput, OnbaseLookupResult } from "../../../../models/systems/onbase/read-documents.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import { readOnbaseDocuments } from "../../tasks/read-documents.js";

const group = {
  ...defineWorkflowStep({ key: "lookup", label: "Search Emergency Contact documents" }),
  system: "onbase",
  description: "Search OnBase by employee ID and Emergency Contact document type. Presence mode does not filter Document Name. Exact-page mode also requires Document Name EMERGENCY CONTACT INFORMATION and compares page bytes when a page digest is supplied.",
  operatorFields: [
    { label: "Comparison mode", sources: [{ nodeId: "lookup", kind: "output", fieldPath: "comparisonMode" }] },
    { label: "Outcome", sources: [{ nodeId: "lookup", kind: "output", fieldPath: "state" }] },
    { label: "Proof unavailable reason", sources: [{ nodeId: "lookup", kind: "output", fieldPath: "reason" }] },
    { label: "Matching documents", sources: [{ nodeId: "lookup", kind: "output", fieldPath: "matches" }] },
  ],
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
