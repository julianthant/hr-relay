import { describe, expect, it } from "vitest";
import { registration } from "../../../src/workflows/oath-signature/index.js";
import { compileRegisteredWorkflow } from "../../../src/backend/app/registries/workflow-descriptors.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { descriptorRuntimeNodes, workflowDryRunSupport } from "../../../src/workflow-kit/workflow.js";
import { oathSignatureKey, OathTargetSchema } from "../../../src/models/systems/ucpath/oath-signature.js";
import { OATH_TARGET } from "../../support/fixtures/oath-signature.js";

describe("Oath Signature workflow", () => {
  it("starts independently and uses real prepare, probe, save and verifier contracts", () => {
    const { descriptor } = compileWorkflow(registration.definition);
    expect(descriptor.id).toBe("oath-signature");
    expect(descriptor.surfaces.inputRun).toBeDefined();
    expect(workflowDryRunSupport(descriptor).state).toBe("supported");
    const nodes = descriptorRuntimeNodes(descriptor);
    expect(nodes.some(node => node.kind === "child-run")).toBe(false);
    const save = nodes.find(node => node.id === "signature-save");
    expect(save).toMatchObject({ kind: "transaction", prepare: { uses: { id: "ucpath/stage-oath-signature" } },
      commit: { uses: { id: "ucpath/save-oath-signature", writeSafety: { completion: { verify: { taskId: "ucpath/verify-oath-signature" } },
        idempotency: { probe: { taskId: "ucpath/match-oath-signature" }, repeat: "forbidden", recoveryAbsence: { kind: "unprovable" } } } } } });
    expect(Object.isFrozen(registration)).toBe(true);
  });
  it("compiles each registered step proof", () => {
    for (const proof of registration.proofs) expect(() => compileRegisteredWorkflow(proof.definition)).not.toThrow();
  });
  it("fences competing dates for the same employee's single oath slot", () => {
    const other = OathTargetSchema.parse({ ...OATH_TARGET, signatureDate: "2026-11-02" });
    expect(oathSignatureKey(OATH_TARGET)).toBe("ucpath:oath-signature|10000001");
    expect(oathSignatureKey(OATH_TARGET)).toBe(oathSignatureKey(other));
    expect(oathSignatureKey(OATH_TARGET)).not.toBe(oathSignatureKey({ ...other, emplId: OathTargetSchema.shape.emplId.parse("10000002") }));
  });
});
