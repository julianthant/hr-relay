import assert from "node:assert/strict";
import { describe,it } from "vitest";
import { z } from "zod";
import { rerunSourceFieldSchema,rerunTargetAccepts,validateRerunValueMappings } from "../../../src/models/validation/rerun-values.js";
import { RerunValueMappingSchema } from "../../../src/models/workflow/rerun-values.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { eidMapping,mappedReadDescriptor } from "../../support/fixtures/rerun-values-fixtures.js";
import { writeFixtureDescriptor } from "../../support/fixtures/write-sequencer-descriptors.js";

describe("explicit Rerun mapping admission", () => {
  it("retains frozen explicit coordinates without inventing a mapping for any other field", () => {
    const descriptor = mappedReadDescriptor();
    assert.deepEqual(descriptor.rerunValues, [eidMapping]);
    assert.ok(Object.isFrozen(descriptor.rerunValues));
    assert.ok(Object.isFrozen(descriptor.rerunValues?.[0]));
    assert.equal(rerunTargetAccepts(descriptor, RerunValueMappingSchema.parse(eidMapping), "10812345"), true);
    assert.equal(rerunTargetAccepts(descriptor, RerunValueMappingSchema.parse(eidMapping), "invalid"), false);
  });
  for (const [name, patch, error] of [
    ["unknown source", { nodeId: "missing" }, /SOURCE_NODE_MISSING/u],
    ["unknown source path", { fieldPath: "missing" }, /Rerun source field/u],
    ["unknown input field", { targetFieldPath: "missing" }, /TARGET_FIELD_MISSING/u],
    ["declared step target", { targetStepKey: "missing" }, /step Rerun values are derived from each manual field's replaces/u],
  ] as const) it(`rejects ${name}`, () => assert.throws(() => mappedReadDescriptor([{ ...eidMapping, ...patch }]), error));
  it("rejects a derived mapping whose omission step is missing", () => {
    const descriptor = mappedReadDescriptor();
    assert.throws(() => rerunTargetAccepts(descriptor, RerunValueMappingSchema.parse({ ...eidMapping, targetStepKey: "missing" }), "10812345"), /TARGET_STEP_MISSING/u);
  });
  it("rejects duplicate coordinates even with another display label", () => {
    assert.throws(() => mappedReadDescriptor([eidMapping, { ...eidMapping, label: "Alias" }]), /duplicate Rerun/u);
  });
  it("rejects protected input targets", () => {
    const descriptor = mappedReadDescriptor();
    assert.throws(() => validateRerunValueMappings({ ...descriptor, nodes: descriptorRuntimeNodes(descriptor),
      protectedInputs: [{ inputPath: "eid" }] }, [eidMapping]), /TARGET_PROTECTED/u);
  });
  it("rejects a mapping that targets the stored Timekeeper initials", () => {
    const descriptor = mappedReadDescriptor();
    const view = { ...descriptor, nodes: descriptorRuntimeNodes(descriptor),
      input: z.strictObject({ eid: z.string(), timekeeperInitials: z.string() }) };
    assert.throws(() => validateRerunValueMappings(view, [{ ...eidMapping, targetFieldPath: "timekeeperInitials" }]),
      /RERUN_MAPPING_TARGET_PROTECTED/u);
  });
  it("preserves nested union constraints and refuses coercion or positional guesses", () => {
    const view = { input: z.object({ value: z.union([z.object({ count: z.number().int().min(2) }), z.object({ other: z.string() })]).optional(),
      coerced: z.coerce.number(), list: z.array(z.string()) }), stepOmissions: [] };
    const mapping = RerunValueMappingSchema.parse({ ...eidMapping, targetFieldPath: "value.count" });
    assert.equal(rerunTargetAccepts(view, mapping, 2), true);
    assert.equal(rerunTargetAccepts(view, mapping, 1), false);
    assert.equal(rerunTargetAccepts(view, RerunValueMappingSchema.parse({ ...mapping, targetFieldPath: "coerced" }), "2"), false);
    assert.throws(() => rerunTargetAccepts(view, RerunValueMappingSchema.parse({ ...mapping, targetFieldPath: "list.0" }), "a"), /dot-delimited object path/u);
  });
  it("transaction paths must name the durable output or proof wrapper", () => {
    const node = descriptorRuntimeNodes(writeFixtureDescriptor).find((entry) => entry.kind === "transaction");
    assert.ok(node?.kind === "transaction");
    assert.throws(() => rerunSourceFieldSchema(node, "receiptId"), /SOURCE_NOT_A_VALUE/u);
    assert.equal(rerunSourceFieldSchema(node, "output.value.receiptId").schema, node.commit.uses.output);
    assert.equal(rerunSourceFieldSchema(node, "proof.value.receiptId").schema, node.commit.uses.writeSafety.completion.proofSchema);
  });
  it("compiles Separations mappings into the registered descriptor and validates existing omission fields", () => {
    const descriptor = DESCRIPTORS.find(({ id }) => id === "separations"); assert.ok(descriptor);
    const mappings = descriptor.rerunValues?.map((mapping) => RerunValueMappingSchema.parse(mapping)); assert.ok(mappings);
    assert.deepEqual(mappings.map(({ fieldPath, targetStepKey, targetFieldPath }) => [fieldPath, targetStepKey, targetFieldPath]), [
      ["lastDayWorked", "kronos-timecard", "lastDayWorked"],
      ["separationDate", "kronos-timecard", "separationDate"],
      ["approvalStatus", "ucpath-transaction", "approvalStatus"],
      ["effectiveDate", "ucpath-transaction", "effectiveDate"],
    ]);
    const date = mappings.find(({ fieldPath }) => fieldPath === "lastDayWorked"); assert.ok(date);
    assert.equal(rerunTargetAccepts(descriptor, date, "09/08/2026"), true);
    assert.equal(rerunTargetAccepts(descriptor, date, "not a date"), false);
    const gate = descriptorRuntimeNodes(descriptor).find(({ kind }) => kind === "gate"); assert.ok(gate);
    assert.throws(() => validateRerunValueMappings({ ...descriptor, nodes: descriptorRuntimeNodes(descriptor) },
      [{ ...date, nodeId: gate.id, fieldPath: "decision" }]), /SOURCE_NOT_A_VALUE/u);
    assert.equal(descriptor.capabilities?.editData, undefined);
  });

});

it("refuses a checkpoint value on a Rerun mapping", () => {
  assert.equal(RerunValueMappingSchema.safeParse(eidMapping).success, true);
  for (const patch of [{ value: "10812345" }, { checkpoint: { output: { eid: "10812345" } } }]) {
    assert.equal(RerunValueMappingSchema.safeParse({ ...eidMapping, ...patch }).success, false);
  }
});
