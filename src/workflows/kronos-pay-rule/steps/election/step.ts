import { ReadWorkbookReference } from "../../../../models/processing/workbooks/read-reference.js";
import { ELECTION_ROSTER_ID, PayRulePlanSchema } from "../../../../models/workflows/kronos-pay-rule/election.js";
import { PayRuleInput } from "../../../../models/workflows/kronos-pay-rule/input.js";
import { ReadElection } from "../../../../models/workflows/kronos-pay-rule/read-election.js";
import { defineStep, defineStepEntries, inheritStepProof, reuseTask, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";

const source = (id: string, operatorField: string, detail: string) =>
  ({ id, operatorField, source: { origin: "Election roster", detail, chain: [] } } as const);
const observed = (label: string, fieldPath: string, example: string) =>
  ({ label, sources: [{ nodeId: "election-plan", kind: "output", fieldPath }], example } as const);

const group = Object.freeze({
  ...defineWorkflowStep({ key: "election", label: "Check the election roster" }), system: "local",
  description: "Find one matching employee and calculate whether the July 2026 election changes their pay rule.",
  operatorFields: [
    observed("Employee", "name", "Example, Alex"), observed("Current rule", "currentPayRule", "SX-8-CT-30"),
    observed("Decision", "reason", "Employee elected cash"),
  ],
  review: {
    pages: [{ id: "roster", title: "Election roster", mode: "Read only", nodeIds: ["election-roster", "election-plan"],
      lines: [
        { id: "match", kind: "read", text: "Find the exact employee ID in the saved worksheet version.", nodeIds: ["election-roster"] },
        { id: "eligibility", kind: "check", text: "Check the existing rule, union, updated status and election before opening People.", nodeIds: ["election-plan"] },
      ],
      fields: [
        source("employee", "Employee", "Name on the matching row."),
        source("current-rule", "Current rule", "Pay rule recorded for this employee in UKG."),
        source("decision", "Decision", "Reason to skip or change the rule."),
      ],
    }],
    branchLabels: [],
  },
} as const);

export function buildElection(author: WorkflowAuthor<typeof PayRuleInput>) {
  const call = reuseTask(group, { id: "election-roster", contract: ReadWorkbookReference, replay: "always-rerun" },
    (input: { emplId: string }) => ({ typeId: ELECTION_ROSTER_ID, keys: [input.emplId] }));
  const roster = author.task(call.identity, [], call.bind);
  const plan = author.task(defineStepEntries(group).task("election-plan", ReadElection, { replay: "always-rerun" }), [roster],
    ({ input, outputs }) => ({ emplId: input.emplId, sources: outputs["election-roster"].sources }));
  return { plan, steps: [[group, [roster, plan]]] as const };
}

export const electionDefinition = defineStep({
  group, build: buildElection,
  nodePurposes: [
    { nodeId: "election-roster", purpose: "Read the election worksheet captured for this run." },
    { nodeId: "election-plan", purpose: "Match one employee and apply the union and election rules." },
  ],
  proof: { id: "kronos-pay-rule-election", order: 58,
    build: (parent: WorkflowDefinition<typeof PayRuleInput>) => ({
      ...inheritStepProof(parent), code: "kpe", label: group.label, summary: group.description,
      steps: (author: WorkflowAuthor<typeof PayRuleInput>) => {
        const built = buildElection(author);
        return { steps: built.steps, result: author.result(PayRulePlanSchema, [built.plan], ({ outputs }) => outputs["election-plan"]) };
      },
    }),
  },
});
