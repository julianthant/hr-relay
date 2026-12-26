import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { WORK_STUDY_TYPED_INPUT } from "../../../../src/models/workflows/work-study/input.js";

export const OMIT_FORM = { fields: [{ key: "reason", label: "Reason", kind: "text" }, { key: "confirmed", label: "Confirmed", kind: "boolean" }] } as unknown as Extract<RunStartWorkflow["steps"][number]["control"], { state: "omittable" }>["form"];
export const plain: RunStartWorkflow = {
  launchModes: { state: "live", supportsDryRun: false },
  workflowId: "plain", version: 1, label: "Plain", categoryId: "operations", role: { kind: "standalone" }, icon: "Search",
  enqueue: "reject-active", requiredWorkbookFields: [],
  inputRun: { state: "present", surface: { placeholder: "Employee ID", parser: {
    split: { kind: "whole-text" }, rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "eid" }],
  } } },
  steps: [
    { key: "read", label: "Read", includedByDefault: true, control: { state: "omittable", form: OMIT_FORM, forces: ["write"] } },
    { key: "write", label: "Write", includedByDefault: true, control: { state: "omittable", form: { fields: [] }, forces: [] } },
    { key: "finish", label: "Finish", includedByDefault: true, control: { state: "required", reason: "Required" } },
    { key: "extra", label: "Extra", includedByDefault: false, control: { state: "omittable", form: { fields: [] }, forces: [] } },
  ],
};
export const other: RunStartWorkflow = { ...plain, workflowId: "other", steps: plain.steps.slice(2) };
export const workStudy: RunStartWorkflow = { ...plain, workflowId: "work-study",
  inputRun: { state: "present", surface: { placeholder: "Employee ID", parser: plain.inputRun.state === "present" ? plain.inputRun.surface.parser : (() => { throw new Error("fixture"); })(), typedInput: WORK_STUDY_TYPED_INPUT } } };
export const snapshot = RerunValuesSnapshotSchema.parse({
  sourceInput: { state: "available", value: { eid: "10812345" } },
  source: { runId: "10000000-0000-4000-8000-000000000001", version: 3, workflow: "plain",
    descriptorVersion: 1, contractFingerprint: "a".repeat(64), outcome: "failed", dryRun: false, priority: "interactive", browserMode: "headed" },
  steps: [{ key: "read", state: "completed", nodes: [{ nodeId: "read", state: "completed", reason: "checkpoint" }] },
    { key: "write", state: "completed", nodes: [{ nodeId: "write", state: "completed", reason: "checkpoint" }] },
    { key: "finish", state: "failed", nodes: [{ nodeId: "finish", state: "failed", reason: "failure" }] }],
  values: [], transactions: [],
});

export const AT = "2026-08-03T10:00:00.000Z";
export const candidate = (field: string, value: unknown, target: Record<string, string> = { targetStepKey: "read", targetFieldPath: field }) => ({
  state: "available", sourceStepKey: "read", nodeId: "read", fieldPath: field, ...target, label: field, value,
  checkpoint: { attempt: 1, writtenAt: AT }, provenance: { path: field, source: "live", observedAt: AT, originalObservedAt: AT } });
