import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { ELECTION_FIELDS, ELECTION_ROSTER_ID } from "../../models/workflows/kronos-pay-rule/election.js";
import { PayRuleCanonicalInput, PayRuleInput } from "../../models/workflows/kronos-pay-rule/input.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { electionDefinition } from "./steps/election/step.js";
import { payRuleUpdateDefinition } from "./steps/update/step.js";

export const kronosPayRuleWorkflow = defineWorkflow({
  id: "kronos-pay-rule", version: 1, code: "kp", label: "Kronos Pay Rules", icon: "CalendarClock", category: "timekeeping",
  summary: "Check the July 2026 overtime election roster and update the matching employee’s pay rule in New Kronos. A dry run stops before Save.",
  requiredWorkbookFields: [...ELECTION_FIELDS],
  workbookReference: { id: ELECTION_ROSTER_ID, keyFieldId: "eid", mode: "keys", writableFields: [] },
  referenceKeys: input => [input.emplId],
  input: PayRuleInput, canonicalInput: PayRuleCanonicalInput, inputSubject: "eid",
  surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: { inputRun: { placeholder: "Separate employee IDs with commas, semicolons or new lines",
    parser: { split: { kind: "delimited", delimiters: [",", ";", "\n"] },
      rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "emplId" }],
      unmatched: "Enter an eight-digit employee ID starting with 10." } } },
  role: defineWorkflowRole({ kind: "composition" }),
  scenarios: ["kronos-pay-rule/election", "kronos-pay-rule/transaction", "kronos-pay-rule/already-set", "kronos-pay-rule/uncertain"],
  identity: { matchKey: input => input.emplId },
  presentation: { title: input => input.emplId, subtitle: () => "July 2026 overtime election" },
  outcomeProjection: { fieldPath: "state", cases: [
    { value: "updated", label: "Pay rule updated", tone: "success" },
    { value: "already-set", label: "Rule already confirmed", tone: "success" },
    { value: "skipped", label: "No change", tone: "warning" },
  ] },
  details: [
    { key: "employee", label: "Employee", source: { kind: "result", fieldPath: "plan.name" }, display: "text" },
    { key: "decision", label: "Election decision", source: { kind: "result", fieldPath: "plan.reason" }, display: "text" },
    { key: "rule", label: "Roster rule", source: { kind: "result", fieldPath: "plan.currentPayRule" }, display: "text" },
  ],
  verdicts: [], nodePurposes: [...electionDefinition.nodePurposes, ...payRuleUpdateDefinition.nodePurposes],
  steps: author => {
    const election = electionDefinition.build(author);
    const update = payRuleUpdateDefinition.build(author, election);
    return { steps: [...election.steps, ...update.steps], result: update.result };
  },
});
