import { z } from "zod";
import assert from "node:assert/strict";
import { it } from "vitest";
import { OnbaseWorkflowInputSchema } from "../../../src/models/workflows/onbase/input.js";
import { EMERGENCY_CONTACT_MEMBER_EXAMPLE } from "../../../src/models/workflows/emergency-contact-member/input.js";
import { approvedEmergencyContact } from "../../../src/rules/ucpath/emergency-contact.js";
import { compileWorkflow, projectRunTimeline } from "../../../src/workflow-kit/workflow-definition.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { emergencyContactMemberWorkflow } from "../../../src/workflows/emergency-contact-member/workflow.js";

const descriptor = compileWorkflow(emergencyContactMemberWorkflow).descriptor;
const nodes = descriptorRuntimeNodes(descriptor);

it("describes live UCPath saves, dry runs and optional OnBase filing", () => {
  assert.match(descriptor.summary ?? "", /saves .*in UCPath.*optionally files .*to OnBase.*Dry runs .*without saving or filing/u);
  assert.equal(descriptor.timeline.find(step => step.key === "contact-preview")?.label, "Save primary contact changes in UCPath");
});

it("files to OnBase as the member's third step, declared after the Save without depending on it", () => {
  assert.deepEqual(descriptor.timeline.map(step => step.key), ["reference-check", "contact-plan", "contact-preview", "onbase-filing"]);
  const save = nodes.findIndex(node => node.id === "contact-preview"), filing = nodes.findIndex(node => node.id === "onbase-filing");
  assert.ok(save >= 0 && filing > save);
  const node = nodes[filing];
  assert.ok(node?.kind === "child-run");
  assert.equal(node.target.id, "onbase");
  assert.equal(node.cardinality, "many");
  assert.equal(node.join, "all-settled");
  assert.equal(node.policy.onChildFailed, "allow-partial");
  assert.equal(node.policy.afterChildRetry, "resume-parent");
  assert.equal(node.await, "terminal");
  assert.deepEqual(node.dependsOn, []);
});

it("starts the child with the approved Employee ID and name, the run's document and the record's first source page", () => {
  const node = nodes.find(candidate => candidate.id === "onbase-filing");
  assert.ok(node?.kind === "child-run");
  const bound = node.bind({ input: EMERGENCY_CONTACT_MEMBER_EXAMPLE, outputs: {} });
  const { emplId, expectedName } = approvedEmergencyContact(EMERGENCY_CONTACT_MEMBER_EXAMPLE.record);
  assert.deepEqual(z.array(OnbaseWorkflowInputSchema).parse(bound), [{ ucpathId: emplId, referenceName: expectedName,
    document: EMERGENCY_CONTACT_MEMBER_EXAMPLE.document,
    sourcePage: EMERGENCY_CONTACT_MEMBER_EXAMPLE.sourcePage }]);
});

it("binds no filing child when another record of the person already files the page", () => {
  const node = nodes.find(candidate => candidate.id === "onbase-filing");
  assert.ok(node?.kind === "child-run");
  assert.deepEqual(node.bind({ input: { ...EMERGENCY_CONTACT_MEMBER_EXAMPLE, sourcePage: null }, outputs: {} }), []);
});

it("binds no filing child when the run's pick is \"do not file\", whatever the source page", () => {
  const node = nodes.find(candidate => candidate.id === "onbase-filing");
  assert.ok(node?.kind === "child-run");
  assert.deepEqual(node.bind({ input: { ...EMERGENCY_CONTACT_MEMBER_EXAMPLE, onbaseFiling: "skip" }, outputs: {} }), []);
  assert.equal(EMERGENCY_CONTACT_MEMBER_EXAMPLE.onbaseFiling, "file");
});

it("refuses a member input without the run's OnBase pick", () => {
  const { onbaseFiling: _onbaseFiling, ...unpicked } = EMERGENCY_CONTACT_MEMBER_EXAMPLE;
  assert.equal(emergencyContactMemberWorkflow.input.safeParse(unpicked).success, false);
});

it("places the generated contact review after the read and before the plan that requires it", () => {
  const plan = projectRunTimeline(descriptor).find(step => step.key === "contact-plan");
  assert.ok(plan !== undefined);
  const ordered = ["read-contacts", "reference-fields-read-contacts", "reference-field-review-read-contacts", "contact-plan"];
  assert.deepEqual(plan.nodes.map(node => node.id).filter(id => ordered.includes(id)), ordered);
  assert.deepEqual(nodes.map(node => String(node.id)).filter(id => ordered.includes(id)), ordered);
  assert.ok(nodes.find(node => node.id === "contact-plan")?.dependsOn.some(id => String(id) === ordered[2]));
});
