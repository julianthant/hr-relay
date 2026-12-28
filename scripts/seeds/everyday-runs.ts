import { taskSpanPath } from "../../src/backend/logs/span-emitter.js";
import { SpanEventWireSchema, type SpanEventWire } from "../../src/models/events/span-wire.js";
import { RunRecordSchema, type RunRecord } from "../../src/models/run/record.js";
import { CompareReferenceFields, referenceComparisonForGate } from "../../src/models/processing/workbooks/reference-fields.js";
import { deriveSchemaHash } from "../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../src/models/workflow/checkpoint.js";
import { compareReferenceFields } from "../../src/workflow-kit/reference-check.js";
import { taskImplFingerprint } from "../../src/workflow-kit/fingerprints.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../src/workflow-kit/workflow.js";
import type { planCopySeed } from "../profiles/seed-copy.js";
import { previewsSaves } from "../profiles/seed-walk.js";

export const demoPeople = [
  ["Synthetic Sam", "00000001", "sam.synthetic@example.test"],
  ["Synthetic Casey", "00000002", "casey.synthetic@example.test"],
  ["Synthetic Alex", "00000003", "alex.synthetic@example.test"],
  ["Synthetic Penny", "00000004", "penny.synthetic@example.test"],
  ["Synthetic Dana", "00000005", "dana.synthetic@example.test"],
  ["Synthetic Pat", "00000006", "pat.synthetic@example.test"],
  ["Synthetic Morgan", "00000007", "morgan.synthetic@example.test"],
  ["Synthetic Terry", "00000008", "terry.synthetic@example.test"],
  ["Synthetic Ivy", "00000009", "ivy.synthetic@example.test"],
  ["Synthetic Max", "00000010", "max.synthetic@example.test"],
  ["Synthetic Quinn", "00000011", "quinn.synthetic@example.test"],
] as const;

const personByState = ["succeeded", "waiting", "cancelled", "queued", "running", "cancelling", "needs-duo", "paused", "failed", "needs-review", "interrupted"];

function demoPerson(state: string) {
  const [name, eid, email] = demoPeople[Math.max(0, personByState.indexOf(state))];
  const [last = name, first = name] = name.split(" ");
  return { name, eid, email, first, last };
}

export const demoPersonName = (state: string): string => demoPerson(state).name;

function demoValues({ name, eid, email, first, last }: ReturnType<typeof demoPerson>): ReadonlyMap<string, string> {
  const day = "09/01/2026";
  return new Map([
    ["Employee ID", eid], ["Searched Employee ID", eid], ["Name", name], ["Employee", name], ["UCPath name", name],
    ["Document name", name], ["Kronos employee", name], ["First name", first], ["Last name", last], ["Work email", email],
    ["Department", "Sample Department"], ["Job title", "Sample Assistant"], ["Payroll title", "Sample Assistant"],
    ["HR status", "Active"], ["Start date", day], ["Employment date", day], ["Oath date", day], ["Effective date", day],
    ["Last day worked", day], ["Separation date", day], ["Position", "40000001"], ["Current position pool", "A"],
    ["Position pool", "F"], ["Position change reason", "JRL"], ["Comments", "Sample comment for the demo"],
    ["Document number", "4510"], ["Termination type", "Voluntary"],
  ]);
}

type TaskEnd = Extract<SpanEventWire, { t: "span.ended"; kind: "task" }>;

function onboardingValue(nodeId: string, field: string, value: string | number | boolean | undefined) {
  if (nodeId === "hire-subject" && field === "state") return "existing-person";
  if (nodeId === "i9-lookup") return field === "state" ? "not-required" : undefined;
  return value;
}

function observedBy(run: RunRecord, workflow: AnyWorkflowDescriptor, ended: TaskEnd, values: ReadonlyMap<string, string>): SpanEventWire[] {
  const node = descriptorRuntimeNodes(workflow).find(candidate =>
    candidate.kind === "task" && taskSpanPath(run.envelope.traceId, candidate.id, 1, 1) === ended.spanPath);
  if (node?.kind !== "task") return [];
  const points = new Map<string, unknown>();
  for (const field of workflow.timeline.flatMap(group => group.operatorFields ?? [])) {
    const source = field.sources.find(candidate => candidate.kind === "output" && candidate.nodeId === node.id);
    if (source === undefined || points.has(field.label)) continue;
    const sample = field.display?.cases[0]?.value ?? values.get(field.label);
    const value = workflow.id === "onboarding" ? onboardingValue(node.id, source.fieldPath, sample) : sample;
    if (value === undefined) continue;
    points.set(field.label, { direction: "read", field: source.fieldPath, values: [{ key: source.fieldPath, value,
      state: "allowed", classification: "safe-diagnostic", transform: "allow" }] });
  }
  if (points.size === 0) return [];
  const { ts, workflow: workflowId, pid, runId, attempt, traceId, spanPath, parentSpanPath } = ended;
  return [SpanEventWireSchema.parse({ t: "data.observed", ts, workflow: workflowId, pid, runId, attempt, traceId, spanPath, parentSpanPath,
    nodeId: node.id, taskId: node.uses.id, observedAt: ts, points: [...points.values()] })];
}

export function demoPlan(plan: ReturnType<typeof planCopySeed>): ReturnType<typeof planCopySeed> {
  const runs = plan.runs.map(row => {
    const person = demoPerson(row.run.lifecycle.state === "terminal" && row.run.lifecycle.outcome === "interrupted" ? "interrupted" : row.state);
    const values = demoValues(person);
    const events = row.events.flatMap((event): SpanEventWire[] => {
      if (event.t !== "span.ended" || event.kind !== "task" || event.outcome !== "done") return [event];
      return [...observedBy(row.run, row.workflow, event, values), event];
    });
    return { ...row, events };
  });
  return { ...plan, runs };
}

type SeedRun = ReturnType<typeof planCopySeed>["runs"][number];

function referenceCheckpoint(run: RunRecord) {
  if (run.lifecycle.state !== "parked-gate") throw new Error("preview-reference-gate-missing");
  const nodeId = referenceComparisonForGate(run.lifecycle.gateId);
  if (nodeId === undefined) throw new Error("preview-reference-comparison-missing");
  const { runId, itemId, workflow, attempt, descriptorVersion, contractFingerprint } = run.envelope;
  const captured = [{ source: "Sample reference roster", sheet: "Spring 2026", rows: [{ row: 14, values: [{ field: "fullName", value: "Synthetic Taylor" }] }] }];
  const compared = compareReferenceFields(captured, [{ field: "fullName", value: demoPersonName("waiting") }], []);
  const value = CompareReferenceFields.output.parse({ captured, ...compared, review: true });
  return RunCheckpointRecordSchema.parse({ runId, itemId, workflowId: workflow, nodeId, attempt,
    claimGeneration: run.claimGeneration, descriptorVersion, contractFingerprint, provenance: [],
    implFingerprint: taskImplFingerprint(CompareReferenceFields), writtenAt: run.lifecycle.parkedAt,
    output: { schemaHash: deriveSchemaHash(CompareReferenceFields.output, "output"), value },
  });
}

function previewRun(row: SeedRun) {
  const writeFree = row.write === undefined && !previewsSaves(row.workflow);
  const run = RunRecordSchema.parse({ ...row.run, envelope: { ...row.run.envelope, browserMode: "headless", ...(writeFree ? { dryRun: false } : {}) } });
  return { ...row, run, checkpoints: row.state === "waiting" ? [referenceCheckpoint(run)] : [] };
}

export function previewSeedPlan(plan: ReturnType<typeof planCopySeed>) {
  const runs = plan.runs.map(previewRun);
  const readOnlyWorkflows = [...new Set(runs.flatMap(row => previewsSaves(row.workflow) ? [] : [row.workflow.id]))];
  return { ...plan, runs, notifications: [], readOnlyWorkflows };
}
