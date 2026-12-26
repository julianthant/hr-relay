import { NewKronosReadPayRuleHistory } from "../../../../models/systems/new-kronos/read-pay-rule-history.js";
import { NewKronosSavePayRule } from "../../../../models/systems/new-kronos/save-pay-rule.js";
import { NewKronosStagePayRule } from "../../../../models/systems/new-kronos/stage-pay-rule.js";
import type { ReviewedPayRule } from "../../../../models/ui/new-kronos-pay-rule.js";
import type { PayRulePlan } from "../../../../models/workflows/kronos-pay-rule/election.js";
import { PayRuleInput } from "../../../../models/workflows/kronos-pay-rule/input.js";
import { ReadNoChange } from "../../../../models/workflows/kronos-pay-rule/read-no-change.js";
import { PayRuleResultSchema } from "../../../../models/workflows/kronos-pay-rule/result.js";
import { defineStep, defineStepEntries, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import { buildElection } from "../election/step.js";

const field = (id: string, label: string, fieldPath: string, example: string) => ({
  id, label, example, transactionFields: [{ nodeId: "save-rule", kind: "input", fieldPath }],
  source: { origin: "Election plan", detail: "Derived from the captured election row for July 2026.", chain: [] },
} as const);

const group = Object.freeze({
  ...defineWorkflowStep({ key: "update", label: "Update the pay rule" }), system: "new-kronos",
  description: "Verify the People record and check for an existing rule. Stage the change and verify it after a live Save.",
  review: {
    pages: [
      { id: "decision", title: "Election decision", mode: "Read only", nodeIds: ["election-route", "no-change"],
        lines: [{ id: "route", kind: "check", text: "Leave the record untouched when the roster calls for no change.", nodeIds: ["election-route", "no-change"] }],
        fields: [],
      },
      { id: "people", title: "People", mode: "Fill form", nodeIds: ["rule-history", "save-rule"], when: [{ "election-route": ["change"] }],
        lines: [
          { id: "employee", kind: "check", text: "Check the employee ID, current rule and existing effective dates.", nodeIds: ["rule-history", "save-rule"] },
          { id: "stage", kind: "action", text: "Enter the proposed rule and date and read both cells back.", nodeIds: ["save-rule"] },
          { id: "save", kind: "click", target: "Save", nodeIds: ["save-rule"], when: [{ "dry-run": ["false"], "save-rule": ["saved", "unconfirmed"] }] },
        ],
        fields: [field("new-rule", "New rule", "newPayRule", "SX-8-OT-30"), field("date", "Effective date", "effectiveDate", "2026-07-01")],
      },
    ],
    branches: [{ nodeId: "election-route", label: "Election decision", initial: "change" }],
    branchLabels: [
      { nodeId: "election-route", outcome: "change", label: "Change the rule" },
      { nodeId: "election-route", outcome: "skipped", label: "Leave the rule unchanged" },
    ],
    outcomes: [
      { nodeId: "election-route", value: "change", then: "Verify the current pay rule and stage the proposed change." },
      { nodeId: "election-route", value: "skipped", then: "Finish with the reason recorded on the election plan." },
    ],
  },
} as const);

function target({ outputs }: { outputs: { "election-plan": PayRulePlan } }) {
  const plan = outputs["election-plan"];
  if (plan.state !== "change") throw new Error("A skipped election cannot update a pay rule");
  return plan.target;
}

function reviewed(scope: { outputs: { "election-plan": PayRulePlan; "rule-history": Pick<ReviewedPayRule, "historyDigest"> } }) {
  return { ...target(scope), historyDigest: scope.outputs["rule-history"].historyDigest };
}

function buildUpdate(author: WorkflowAuthor<typeof PayRuleInput>, election: ReturnType<typeof buildElection>) {
  const route = author.branch({ step: group, id: "election-route", label: "Check whether the rule needs an update",
    cases: { change: ["rule-history", "save-rule"], skipped: ["no-change"] } }, [election.plan], ({ outputs }) => outputs["election-plan"].state);
  const skip = author.task(defineStepEntries(group).task("no-change", ReadNoChange, { replay: "checkpoint" }), [election.plan],
    ({ outputs }) => ReadNoChange.input.parse(outputs["election-plan"]));
  const history = author.task(defineStepEntries(group).task("rule-history", NewKronosReadPayRuleHistory, { replay: "always-rerun" }), [election.plan], target);
  const save = author.transaction(defineStepEntries(group).transaction("save-rule", {
    label: "Save the pay rule in People", prepare: NewKronosStagePayRule, commit: NewKronosSavePayRule,
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 120_000,
  }), [election.plan, history], { prepareBind: reviewed, commitBind: reviewed });
  return { steps: [[group, [route, history, save, skip]]] as const,
    result: author.result(PayRuleResultSchema, [election.plan, skip, history, save], ({ outputs }) => {
      const plan = outputs["election-plan"];
      if (plan.state === "skipped") return outputs["no-change"];
      const saved = outputs["save-rule"];
      const state = saved.disposition === "committed" && outputs["rule-history"].existing === null ? "updated" : "already-set";
      return PayRuleResultSchema.parse({ state, plan, receipt: saved.output.receipt });
    }),
  };
}

export const payRuleUpdateDefinition = defineStep({
  group, build: buildUpdate,
  nodePurposes: [
    { nodeId: "election-route", purpose: "Avoid opening Kronos for unchanged or unrecognized elections." },
    { nodeId: "no-change", purpose: "Keep the skipped outcome and reason without a browser session." },
    { nodeId: "rule-history", purpose: "Keep a fingerprint of the dated assignments for verification after a restart." },
    { nodeId: "save-rule", purpose: "Stage one verified rule change and read the saved record again." },
  ],
  proof: { id: "kronos-pay-rule-update", order: 59, build: (parent: WorkflowDefinition<typeof PayRuleInput>) => ({
    ...inheritStepProof(parent), code: "kpu", label: group.label, summary: group.description,
    steps: (author: WorkflowAuthor<typeof PayRuleInput>) => {
      const election = buildElection(author);
      const update = buildUpdate(author, election);
      return { steps: [...election.steps, ...update.steps], result: update.result };
    },
  }) },
});
