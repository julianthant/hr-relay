import { ActionConditionRuleSchema, ArtifactSinkIdSchema, EditDataPolicySchema, STANDARD_WORKFLOW_ACTIONS, VerdictDefinitionSchema } from "../../../src/models/workflow/presentation.js";
import { describe, expect, it } from "vitest";
import { WorkflowOperatorFieldSchema, TimelineCategorySpecSchema, TimelineCategoryProjectionSchema } from "../../../src/models/workflow/presentation.js";

const field = { label: "Typed value", sources: [{ nodeId: "reading", kind: "output", fieldPath: "state" }], display: { cases: [{ value: true, text: "Boolean yes" }, { value: "true", text: "String true" }, { value: 1, text: "Number one" }] } };
describe("operator field scalar display declaration", () => {
  it("round trips typed cases through every owning timeline schema", () => {
    expect(WorkflowOperatorFieldSchema.parse(JSON.parse(JSON.stringify(field)))).toEqual(field);
    for (const [schema, nodes] of [[TimelineCategorySpecSchema, ["reading"]], [TimelineCategoryProjectionSchema, [{ id: "reading", label: "Read" }]]] as const) {
      expect(schema.parse({ key: "reading", label: "Read", nodes, operatorFields: [field] }).operatorFields?.[0]).toEqual(field);
    }
  });
  it("rejects duplicate typed literals and invalid display values", () => {
    for (const value of [true, "true", 1]) expect(WorkflowOperatorFieldSchema.safeParse({ ...field, display: { cases: [{ value, text: "A" }, { value, text: "B" }] } }).success).toBe(false);
    for (const display of [{ cases: [] }, { cases: [{ value: null, text: "Null" }] }, { cases: [{ value: {}, text: "Object" }] }, { cases: [{ value: 1, text: " " }] }]) expect(WorkflowOperatorFieldSchema.safeParse({ ...field, display }).success).toBe(false);
    expect(WorkflowOperatorFieldSchema.parse({ label: field.label, sources: field.sources }).display).toBeUndefined();
  });
});

it("accepts verdict data and rejects executable mappings", () => {
  const verdict = { key: "found", label: "Found", tone: "success" };
  expect(VerdictDefinitionSchema.parse(verdict)).toEqual(verdict);
  expect(VerdictDefinitionSchema.safeParse({ ...verdict, match: () => true }).success).toBe(false);
});

it("restricts action conditions to named run states", () => {
  expect(ActionConditionRuleSchema.parse({ action: "retry", requires: "failed" }).requires).toBe("failed");
  expect(ActionConditionRuleSchema.safeParse({ action: "retry", requires: () => true }).success).toBe(false);
});

it("pins the ordinary action set without write resolution", () => {
  expect(STANDARD_WORKFLOW_ACTIONS.enabled).toEqual(["retry", "restart", "cancel", "bump", "rename", "delete"]);
});

it("distinguishes visible data from explicit correction paths", () => {
  expect(EditDataPolicySchema.parse(true)).toBe(true);
  const target = { nodeId: "reading", fieldPath: "name", label: "Name" };
  expect(EditDataPolicySchema.parse({ fields: [target] })).toEqual({ fields: [target] });
  expect(EditDataPolicySchema.safeParse({ fields: [{ label: "Name" }] }).success).toBe(false);
});

it("keys artifact sinks by infrastructure alone", () => {
  expect(ArtifactSinkIdSchema.options).toEqual(["xlsx-retention", "documents-file"]);
  expect(ArtifactSinkIdSchema.safeParse("person-lookup").success).toBe(false);
});
