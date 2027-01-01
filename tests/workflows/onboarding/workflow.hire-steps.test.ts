import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { registration } from "../../../src/workflows/onboarding/index.js";
import type { WorkflowTimelineGroup } from "../../../src/workflow-kit/workflow-definition.js";

const HIRE_STEPS = ["hire-review", "i9-creation", "ucpath-hire", "master-results"] as const;
type HireStep = typeof HIRE_STEPS[number];

const NODE_IDS: Record<HireStep, readonly string[]> = {
  "hire-review": ["hire-findings", "other-hires", "hire-review"],
  "i9-creation": ["write-plan", "i9-route", "i9-profile-plan", "i9-profile-save", "i9-remote-create"],
  "ucpath-hire": ["hire-create", "hire-receipt", "concurrent-hire-create", "concurrent-hire-receipt"],
  "master-results": ["master-results", "concurrent-master-results"],
};

const MANUALS: Record<HireStep, unknown> = {
  "hire-review": {
    off: "values",
    form: { fields: [
      { key: "decision", label: "Hire review decision", kind: "enum", values: ["New hire", "Existing person", "Undecided"] },
      { key: "emplId", label: "Reviewed employee ID", kind: "eid", optional: true, withheld: true, requiredWhen: { field: "decision", equals: "Existing person" } },
    ] },
    produces: {},
    skips: ["hire-findings", "other-hires", "hire-review"],
    skipsGatesAndTransactions: true,
  },
  "i9-creation": {
    off: "manual", form: { fields: [] }, produces: {},
    skips: ["write-plan", "i9-route", "i9-profile-plan", "i9-profile-save", "i9-remote-create"], skipsGatesAndTransactions: true,
  },
  "ucpath-hire": {
    off: "manual", form: { fields: [] }, produces: {},
    skips: ["hire-create", "hire-receipt", "concurrent-hire-create", "concurrent-hire-receipt"], skipsGatesAndTransactions: true,
  },
  "master-results": {
    off: "manual", form: { fields: [] }, produces: {},
    skips: ["master-results", "concurrent-master-results"],
  },
};

const HIRE_REVIEW_FIELD_SOURCES = [
  ["Scan completeness", "state"], ["Observed at", "observedAt"], ["Transaction", "rows.transactionId"],
  ["Approval status", "rows.approvalStatus"], ["UCPath name", "rows.displayedName"], ["Employee ID", "rows.emplId"],
  ["Effective date", "rows.effectiveDate"], ["Position", "rows.positionNumber"], ["Tracker Profile ID", "rows.profileId"],
].map(([label, fieldPath]) => [label, [{ nodeId: "hire-findings", kind: "output", fieldPath }]]);

type Steps = readonly (readonly [WorkflowTimelineGroup, readonly { readonly id: string }[]])[];
function hireGroups(steps: Steps) {
  return HIRE_STEPS.map(key => {
    const found = steps.find(([group]) => group.key === key);
    assert.ok(found, key);
    return found;
  });
}
const hireNodeIds = new Set(HIRE_STEPS.flatMap(key => NODE_IDS[key]));

function assertHireSteps(steps: Steps) {
  const groups = hireGroups(steps);
  assert.deepEqual(steps.map(([group]) => group.key).filter(key => (HIRE_STEPS as readonly string[]).includes(key)), [...HIRE_STEPS]);
  assert.deepEqual(groups.map(([group, entries]) => [group.key, entries.map(entry => entry.id)]), HIRE_STEPS.map(key => [key, NODE_IDS[key]]));
  assert.deepEqual(groups.map(([group]) => [group.key, group.manual]), HIRE_STEPS.map(key => [key, MANUALS[key]]));
  assert.deepEqual(groups.map(([group]) => [group.key, group.system]), [["hire-review", "ucpath"], ["i9-creation", "i9"], ["ucpath-hire", "ucpath"], ["master-results", "local"]]);
  const review = groups[0]?.[0];
  assert.ok(review);
  assert.deepEqual(review.operatorFields?.map(field => [field.label, field.sources]), HIRE_REVIEW_FIELD_SOURCES);
}

describe("onboarding hire steps", () => {
  it("pins the four hire steps' node ids, entry order and manual fields in the compiled workflow", () => {
    assertHireSteps(registration.definition.steps);
    assert.deepEqual(registration.definition.nodePurposes?.map(({ nodeId }) => nodeId).filter(nodeId => hireNodeIds.has(nodeId)), [
      "hire-findings", "other-hires", "hire-review", "write-plan", "i9-route", "i9-profile-plan", "i9-profile-save", "i9-remote-create",
      "hire-create", "hire-receipt", "concurrent-hire-create", "concurrent-hire-receipt", "concurrent-master-results", "master-results",
    ]);
  });

  it("pins the hire-writes step proof to the same four steps", () => {
    const proof = registration.proofs.find(({ definition }) => definition.id === "onboarding-hire-writes");
    assert.ok(proof);
    assert.deepEqual([proof.definition.code, proof.order, proof.definition.role], ["onhw", 18, { kind: "chunk-harness", of: "onboarding", step: "hire-review" }]);
    assert.deepEqual(proof.definition.steps.map(([group]) => group.key),
      ["crm-data", "ucpath-search", "i9-search", ...HIRE_STEPS]);
    assertHireSteps(proof.definition.steps);
    assert.deepEqual(proof.definition.nodePurposes?.filter(({ nodeId }) => hireNodeIds.has(nodeId)),
      registration.definition.nodePurposes?.filter(({ nodeId }) => hireNodeIds.has(nodeId)));
  });
});
