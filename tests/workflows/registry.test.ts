import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { STEP_PROOF_DESCRIPTORS } from "../../src/backend/app/registries/step-proof-modules.js";
import { DESCRIPTORS, CHILD_ONLY_WORKFLOW_MODULES, SERVER_REGISTRY, WORKFLOW_MODULES, workflowModuleOf } from "../../src/backend/app/registries/workflow-registry.js";
import { descriptorRuntimeNodes, workflowDryRunSupport } from "../../src/workflow-kit/workflow.js";
import { childUnsupportedPreviewRoot, childUnsupportedPreviewTarget } from "../support/fixtures/child-execution-write-workflow.js";
import { createWorkflowDescriptorRegistry } from "../../src/workflows/registry.js";
import { plan1Child, plan1Leaf, plan1Parent } from "../support/fixtures/plan1-operation-workflows.js";

describe("the declared active-run policy, as the modal states it", () => {

  it("no registered workflow declares supersede-active", () => {

    assert.deepEqual(
      DESCRIPTORS.filter((descriptor) => descriptor.enqueue === "supersede-active").map((d) => d.id),
      [],
    );
  });
});

describe("the descriptor prose the modal draws", () => {
  it("finds a summary on every registered workflow, and treats absence as legal anyway", () => {

    for (const descriptor of DESCRIPTORS) {
      assert.equal(typeof descriptor.summary, "string", `${descriptor.id} declares no summary`);
      assert.ok((descriptor.summary ?? "").trim().length > 0);
    }
  });

  it("exposes the I-9 Check, Emergency Contact and Standalone OCR PDF starts without giving a workflow two start methods", () => {

    assert.deepEqual(
      DESCRIPTORS.filter((descriptor) => descriptor.surfaces.uploadRun !== undefined).map((d) => d.id),
      ["i9-check-start", "emergency-contact", "oath-upload", "onbase-import", "standalone-ocr"],
    );
    for (const descriptor of DESCRIPTORS) {
      assert.ok(Number(descriptor.surfaces.uploadRun !== undefined) + Number(descriptor.surfaces.inputRun !== undefined) <= 1, descriptor.id);
    }
  });
});

describe("workflow descriptor registry", () => {
  it("resolves declared children without listing or publicly resolving them", () => {
    const registry = createWorkflowDescriptorRegistry(
      [...DESCRIPTORS, plan1Parent.descriptor],
      [...CHILD_ONLY_WORKFLOW_MODULES.map(module => module.descriptor), plan1Child.descriptor, plan1Leaf.descriptor],
    );
    expect(registry.descriptors).toEqual([...DESCRIPTORS, plan1Parent.descriptor]);
    for (const descriptor of registry.descriptors) expect(registry.resolve(descriptor.id)).toBe(descriptor);
    for (const child of [plan1Child, plan1Leaf]) expect(registry.resolve(child.descriptor.id)).toBeUndefined();
    expect(registry.resolveChild(plan1Parent.descriptor.id, plan1Child.descriptor.id)).toBe(plan1Child.descriptor);
    expect(registry.resolveChild(plan1Child.descriptor.id, plan1Leaf.descriptor.id)).toBe(plan1Leaf.descriptor);
    expect(registry.resolveChild(plan1Parent.descriptor.id, plan1Leaf.descriptor.id)).toBe(plan1Leaf.descriptor);
    expect(Object.isFrozen(registry)).toBe(true);
    expect(Object.isFrozen(registry.descriptors)).toBe(true);
  });

  it("refuses unknown targets and undeclared or unknown parents", () => {
    expect(() => createWorkflowDescriptorRegistry([plan1Parent.descriptor], [plan1Child.descriptor]))
      .toThrow(`workflow delegation target ${plan1Leaf.descriptor.id} is not registered`);
    const registry = createWorkflowDescriptorRegistry([plan1Child.descriptor], [plan1Leaf.descriptor]);
    expect(() => registry.resolveChild("unknown-parent", plan1Leaf.descriptor.id)).toThrow(/does not declare delegation/u);
    expect(() => registry.resolveChild(plan1Leaf.descriptor.id, plan1Child.descriptor.id)).toThrow(/does not declare delegation/u);
    for (const id of ["unknown-child", "constructor", "toString", "__proto__"]) {
      expect(registry.resolve(id)).toBeUndefined();
      expect(() => registry.resolveChild(plan1Child.descriptor.id, id)).toThrow(/is not registered/u);
    }
  });

  it("runs every child-only workflow only as another workflow's delegated child", () => {
    const children = CHILD_ONLY_WORKFLOW_MODULES.map(module => module.descriptor);
    const registry = createWorkflowDescriptorRegistry(DESCRIPTORS, children);
    const delegated = new Set([...DESCRIPTORS, ...children].flatMap(descriptor => descriptorRuntimeNodes(descriptor)
      .flatMap(node => node.kind === "child-run" ? [String(node.target.id)] : [])));
    for (const { id } of children) {
      expect(registry.resolve(id)).toBeUndefined();
      expect(delegated).toContain(String(id));
    }
  });

  it("resolves OnBase only through approved filing parents and never lists it", () => {
    const children = CHILD_ONLY_WORKFLOW_MODULES.map(module => module.descriptor);
    const registry = createWorkflowDescriptorRegistry(DESCRIPTORS, children);
    const onbase = children.find(descriptor => descriptor.id === "onbase");
    assert.ok(onbase);
    expect(registry.resolve("onbase")).toBeUndefined();
    expect(registry.descriptors.some(descriptor => descriptor.id === "onbase")).toBe(false);
    expect(registry.resolveChild("emergency-contact-member", "onbase")).toBe(onbase);
    expect([...DESCRIPTORS, ...children].filter(descriptor => descriptorRuntimeNodes(descriptor)
      .some(node => node.kind === "child-run" && node.target.id === "onbase")).map(descriptor => descriptor.id)).toEqual(["onbase-import", "emergency-contact-member"]);
  });

  it("derives a parent preparation boundary from real registered descendants", () => {
    const parent = workflowModuleOf("emergency-contact").descriptor;
    assert.deepEqual(workflowDryRunSupport(parent), { state: "supported", firstDelegationNodeId: "members" });
    assert.deepEqual(workflowDryRunSupport(plan1Leaf.descriptor), { state: "unsupported", reason: "no-transaction-node" });
  });

  it("refuses a descendant's unsupported write even when the parent can prepare locally", () => {
    createWorkflowDescriptorRegistry([childUnsupportedPreviewRoot.descriptor], [childUnsupportedPreviewTarget.descriptor]);
    assert.deepEqual(workflowDryRunSupport(childUnsupportedPreviewRoot.descriptor), { state: "unsupported",
      reason: "descendant-declares-unsupported", workflowId: childUnsupportedPreviewTarget.descriptor.id, nodeId: "write" });
  });

  it("refuses a copied descriptor before deriving preview eligibility", () => {
    assert.throws(() => createWorkflowDescriptorRegistry([plan1Child.descriptor], [{ ...plan1Leaf.descriptor }]), /exact object/u);
  });

  it("registers only workflows that can start without a parent", () => {
    expect(DESCRIPTORS.map(({ id }) => String(id))).toEqual([
      "person-lookup",
      "ucpath-transaction-lookup",
      "process-eid",
      "separations",
      "onboarding",
      "work-study",
      "salary-cost-transfer",
      "i9-check-start",
      "crm-doc-download",
      "emergency-contact",
      "oath-signature",
      "oath-upload",
      "onbase-import",
      "onbase-lookup",
      "comp-update",
      "kronos-pay-rule",
      "standalone-ocr",
      "ucpath-check",
    ]);
    expect(WORKFLOW_MODULES.map(({ descriptor }) => String(descriptor.id))).toEqual([
      "person-lookup",
      "ucpath-transaction-lookup",
      "process-eid",
      "separations",
      "onboarding",
      "work-study",
      "salary-cost-transfer",
      "i9-check-start",
      "crm-doc-download",
      "emergency-contact",
      "oath-signature",
      "oath-upload",
      "onbase-import",
      "onbase-lookup",
      "comp-update",
      "kronos-pay-rule",
      "standalone-ocr",
      "ucpath-check",
    ]);
    expect(Object.keys(SERVER_REGISTRY)).toEqual([
      "person-lookup", "ucpath-transaction-lookup", "process-eid", "separations", "onboarding",
      "work-study", "salary-cost-transfer", "i9-check-start", "crm-doc-download", "emergency-contact", "oath-signature", "oath-upload", "onbase-import", "onbase-lookup", "comp-update", "kronos-pay-rule", "standalone-ocr", "ucpath-check",
    ]);
    for (const descriptor of STEP_PROOF_DESCRIPTORS) {
      expect(() => workflowModuleOf(descriptor.id)).toThrow(/not registered/u);
    }
  });

  it("keeps separations steps inside its one timeline", () => {
    const separations = workflowModuleOf("separations").descriptor;
    expect(separations?.timeline.map(({ key, label }) => [key, label])).toEqual([
      ["reference-check", "Reference spreadsheets"],
      ["kuali-extraction", "Kuali extraction"],
      ["identity-check", "Identity check"],
      ["kronos-timecard", "Kronos timecard"],
      ["identity-review", "Identity approval"],
      ["pending-termination", "Pending terminations"],
      ["ucpath-transaction", "UCPath transaction"],
      ["kuali-finalization", "Kuali finalization"],
    ]);
  });
});
