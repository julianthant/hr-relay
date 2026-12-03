import type { z } from "zod";
import { SearchPersonOrgAssignments } from "../../../../models/systems/ucpath/search-person-org.js";
import { defineCanonicalInput } from "../../../../models/workflow/canonical-input.js";
import { PERSON_LOOKUP_EXAMPLE_EID } from "../../../../models/workflows/person-lookup/input.js";
import { UcpathCheckInput, UcpathCheckResult, ucpathCheckJobRowExample } from "../../../../models/workflows/ucpath-check/input.js";
import { ReadUcpathCheckJobRow, UcpathCheckInput as JobRowInput } from "../../../../models/workflows/ucpath-check/read-job-row.js";
import type { Eid } from "../../../../rules/identity/ids.js";
import type { WorkflowAuthor, WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineStep, inheritStepProof, reuseTask } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep, requireFact } from "../../../../workflow-kit/workflow.js";
import { ucpathCheckJobRowSurface } from "../../input-run.js";

const group = {
  ...defineWorkflowStep({ key: "job-row", label: "Read current job row" }),
  description: "Find the employee by ID in Person Organizational Summary and read the job status and termination date.",
  system: "ucpath",
  operatorFields: [
    {
      label: "Lookup result", visibility: "logs",
      sources: [{ nodeId: "job-row", kind: "output", fieldPath: "state" }],
      display: { cases: [
        { value: "found", text: "Found" },
        { value: "not-found", text: "Person not found" },
        { value: "multiple-matches", text: "Multiple matches" },
      ] },
    },
    {
      label: "Job status", visibility: "logs",
      sources: [{ nodeId: "job-row", kind: "output", fieldPath: "jobStatus" }],
      display: { cases: [
        { value: "active", text: "Active" },
        { value: "inactive", text: "Inactive" },
        { value: "terminated", text: "Terminated" },
        { value: "unknown", text: "Unknown" },
      ] },
    },
    { label: "Termination date", visibility: "logs", sources: [{ nodeId: "job-row", kind: "output", fieldPath: "terminationDate" }] },
  ],
  review: {
    pages: [{
      id: "person-org-summary",
      title: "Person Organizational Summary",
      mode: "Fill form",
      nodeIds: ["search-person", "job-row"],
      lines: [
        { id: "search", kind: "click", target: "Search", nodeIds: ["search-person"] },
        { id: "read-job-row", kind: "read", text: "Reads job status and termination date when exactly one job row matches.", nodeIds: ["job-row"] },
      ],
      fields: [{
        id: "employee-id", label: "Employee ID", inputField: "emplId", example: PERSON_LOOKUP_EXAMPLE_EID,
        source: { origin: "Run input", detail: "The employee ID supplied through the Assistant.", chain: [] },
      }],
    }],
    branchLabels: [],
  },
} as const;

const when = { kind: "equals", of: { from: "input", path: "checkKind" }, value: "job-row" } as const;

function build<Input extends z.ZodType<{ emplId: Eid }>>(author: WorkflowAuthor<Input>) {
  const search = reuseTask(group, { id: "search-person", contract: SearchPersonOrgAssignments, label: "Search for employee", replay: "always-rerun", when },
    (input: { emplId: Eid }) => ({ kind: "by-eid" as const, emplId: input.emplId }));
  const person = author.task(search.identity, [], search.bind);
  const row = author.task({ id: "job-row", step: group, contract: ReadUcpathCheckJobRow, replay: "always-rerun", when },
    [person], ({ input, outputs }) => ({
      emplId: input.emplId, search: requireFact(outputs["search-person"], "search-person", "result"),
    }));
  return { steps: [[group, [person, row]]] as const, row };
}

export const ucpathCheckJobRow = defineStep({
  group, build,
  proof: {
    id: "ucpath-check-job-row", order: 40,
    build: (parent: WorkflowDefinition<typeof UcpathCheckInput, typeof UcpathCheckResult>) => ({
      ...inheritStepProof(parent), code: "ucj", label: group.label, summary: "Proves the UCPath job-row check through the employee ID search.",
      input: JobRowInput,
      canonicalInput: defineCanonicalInput(JobRowInput, JobRowInput, [ucpathCheckJobRowExample]),
      surfaces: { inputRun: ucpathCheckJobRowSurface },
      scenarios: ["ucpath-check/job-row"],
      steps(author: WorkflowAuthor<typeof JobRowInput>) {
        const { steps, row } = build(author);
        return { steps, result: author.result(ReadUcpathCheckJobRow.output, [row], ({ outputs }) =>
          requireFact(outputs["job-row"], "job-row", "result")) };
      },
    }),
  },
});
