import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { I9CheckCanonicalInput, I9CheckInput, i9CheckMatchKey } from "../../models/workflows/i9-check/input.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { i9CheckPersonLookupDefinition } from "./steps/person-lookup/step.js";
import { i9CheckPersonMatchDefinition } from "./steps/person-match/step.js";
import { i9CheckRosterMatchDefinition } from "./steps/roster-match/step.js";
import { defineReferenceCheck } from "../../workflow-kit/reference-check.js";
export const I9_CHECK_NODE_PURPOSES = [
  { nodeId: "identifier-match", purpose: "Search UCPath using usable identifiers without changing HR records." },
  { nodeId: "initial-name-search", purpose: "Read UCPath candidates when OCR supplied no usable identifier tuple." },
  { nodeId: "match-outcome", purpose: "Accept only a unique confirmed identifier match." },
  { nodeId: "initial-candidates", purpose: "Retain every initial name-search candidate and its chosen hire date." },
  { nodeId: "name-search", purpose: "Read all departments for hire-date corroboration when identifiers did not resolve identity." },
  { nodeId: "employment-candidates", purpose: "Retain every follow-up name-search candidate and its chosen hire date." },
  { nodeId: "retention-row", purpose: "Rematch the Action History evidence and derive one retention row." },
] as const;
export const i9CheckWorkflow = defineWorkflow({
  id: "i9-check",
  requiredWorkbookFields: [],
  referenceCheck: defineReferenceCheck({ key: "eid", lookupName: "person.name", input: { fullName: "person.name", firstName: "person.firstName", lastName: "person.lastName", dob: "person.dob", hireDate: "person.hireDate" }, outputs: {
    "match-outcome": { eid: "identity.eid", fullName: "identity.name" },
    "retention-row": { eid: "identity.eid", fullName: "identity.name", hireDate: "row.hireDate", separationDate: "row.separationDate" },
  } }),
  version: 1,
  code: "ic",
  label: "I-9 Check person",
  icon: "ClipboardCheck",
  category: "separation",
  summary: "Checks one OCR-derived person in UCPath and produces an I-9 retention row for the workbook library.",
  input: I9CheckInput,
  canonicalInput: I9CheckCanonicalInput,
  inputSubject: "name",
  identity: { matchKey: i9CheckMatchKey },
  presentation: { title: input => input.person.name, subtitle: () => "I-9 retention check" },
  surface: { shape: "operation-member" },
  surfaces: {},
  enqueue: "reject-active",
  actions: STANDARD_WORKFLOW_ACTIONS,
  role: defineWorkflowRole({ kind: "composition" }),
  scenarios: ["i9-check/person", "i9-check/reference-check"],
  details: [
    { key: "employee-id", label: "EID", source: { kind: "result", fieldPath: "row.ucpathEmplId" }, display: "eid", queue: { order: 1,
      from: [{ nodeId: "retention-row", fieldPath: "identity.eid" }, { nodeId: "match-outcome", fieldPath: "identity.eid" }] } },
    { key: "outcome", label: "UCPath", source: { kind: "result", fieldPath: "row.foundInUcpath" }, display: "text" },
    { key: "action", label: "Retention action", source: { kind: "result", fieldPath: "row.action" }, display: "text",
      queue: { order: 2, from: [{ nodeId: "retention-row", fieldPath: "row.action" }], groupable: true } },
    { key: "pps", label: "PPS ID", source: { kind: "result", fieldPath: "row.ppsEid" }, display: "text" },
    { key: "separation", label: "Separation date", source: { kind: "result", fieldPath: "row.separationDate" }, display: "date",
      queue: { order: 3, from: [{ nodeId: "retention-row", fieldPath: "row.separationDate" }] } },
  ],
  nodePurposes: I9_CHECK_NODE_PURPOSES,
  steps: author => {
    const matched = i9CheckPersonMatchDefinition.build(author);
    const looked = i9CheckPersonLookupDefinition.build(author, matched);
    const roster = i9CheckRosterMatchDefinition.build(author, matched, looked);
    return { steps: [...matched.steps, ...looked.steps, ...roster.steps], result: roster.result };
  },
});
