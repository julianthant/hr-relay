import { defineCanonicalInput } from "../../models/workflow/canonical-input.js";
import { PERSON_LOOKUP_EXAMPLE_EID } from "../../models/workflows/person-lookup/input.js";
import { UcpathCheckInput } from "../../models/workflows/ucpath-check/read-job-row.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { ucpathCheckJobRow } from "./steps/job-row/step.js";

const example = { emplId: PERSON_LOOKUP_EXAMPLE_EID, checkKind: "job-row" } as const;

export const ucpathCheckWorkflow = defineWorkflow({
  id: "ucpath-check",
  version: 1,
  code: "uc",
  label: "Check in UCPath",
  summary: "Reads the current job status and termination date in UCPath for one employee ID.",
  icon: "Search",
  category: "search",
  requiredWorkbookFields: [],
  input: UcpathCheckInput,
  canonicalInput: defineCanonicalInput(UcpathCheckInput, UcpathCheckInput, [example]),
  inputSubject: "eid",
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: { enabled: ["cancel", "delete"] },
  role: defineWorkflowRole({ kind: "composition" }),
  scenarios: ["ucpath-check/job-row"],
  identity: { matchKey: ({ checkKind, emplId }) => `${checkKind}:${emplId}` },
  presentation: { title: ({ emplId }) => emplId },
  capabilities: { review: false, editData: false },
  details: [],
  verdicts: [],
  outcomeProjection: { fieldPath: "state", cases: [
    { value: "found", label: "Found", tone: "success" },
    { value: "not-found", label: "Person not found", tone: "neutral" },
    { value: "multiple-matches", label: "Multiple matches", tone: "warning" },
  ] },
  surfaces: { inputRun: {
    assistantOnly: true,
    placeholder: "Enter one employee ID to check the current job row",
    parser: {
      split: { kind: "whole-text" },
      rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "emplId" }],
      constants: [{ field: "checkKind", value: { kind: "text", text: example.checkKind } }],
      unmatched: "Enter one employee ID.",
    },
    examples: [{
      key: "job-row", label: "Check a job row", text: example.emplId,
      note: "Reads job status and termination date.",
    }],
  } },
  steps: ucpathCheckJobRow.build,
});
