import type { z } from "zod";
import { taskSpanPath } from "../../src/backend/logs/span-emitter.js";
import type { SpanEventWire } from "../../src/models/events/span-wire.js";
import { RunRecordSchema, type RunRecord } from "../../src/models/run/record.js";
import { CompareReferenceFields, referenceComparisonForGate, type ReadReferenceFieldsRequestSchema, type ReferenceSheet } from "../../src/models/processing/workbooks/reference-fields.js";
import { deriveSchemaHash } from "../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../src/models/workflow/checkpoint.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { JsonValueSchema, type JsonObject, type JsonValue } from "../../src/rules/validation/canonical-json.js";
import { compareReferenceCapture } from "../../src/workflow-kit/reference-check.js";
import { taskImplFingerprint } from "../../src/workflow-kit/fingerprints.js";
import { descriptorRuntimeNodes } from "../../src/workflow-kit/workflow.js";
import type { planCopySeed } from "../profiles/seed-copy.js";
import type { SeedSlot } from "../profiles/seed-run.js";
import { previewsSaves } from "../profiles/seed-walk.js";
import { observedEvents, sampleTaskOutputs } from "./task-outputs.js";

export const demoPeople = [
  ["Synthetic Sam", "10000001", "sam.synthetic@example.test"],
  ["Synthetic Casey", "10000002", "casey.synthetic@example.test"],
  ["Synthetic Alex", "10000003", "alex.synthetic@example.test"],
  ["Synthetic Penny", "10000004", "penny.synthetic@example.test"],
  ["Synthetic Dana", "10000006", "dana.synthetic@example.test"],
  ["Synthetic Pat", "10000009", "pat.synthetic@example.test"],
  ["Synthetic Morgan", "10000042", "morgan.synthetic@example.test"],
  ["Synthetic Terry", "10001234", "terry.synthetic@example.test"],
  ["Synthetic Ivy", "10000077", "ivy.synthetic@example.test"],
  ["Synthetic Max", "10111111", "max.synthetic@example.test"],
  ["Synthetic Quinn", "10123456", "quinn.synthetic@example.test"],
] as const;

export const lookupOnlyPeople = {
  guest: ["Synthetic Guest", "10000022"],
  absent: ["Synthetic Nobody", "10000123"],
} as const;

const personByState = ["succeeded", "waiting", "cancelled", "queued", "running", "cancelling", "needs-duo", "paused", "failed", "needs-review", "interrupted"];

export const demoPersonName = (state: string): string => demoPeople[Math.max(0, personByState.indexOf(state))][0];

export function demoSlotPersonName(slot: SeedSlot): string {
  if ("live" in slot || slot.state !== "failed") return demoPersonName(slot.state === "needs-review" ? "interrupted" : slot.state);
  const hash = sha256Hex(`${slot.workflow.id}/${slot.day}/${slot.state}`);
  return demoPeople[Number.parseInt(hash.slice(0, 8), 16) % demoPeople.length][0];
}

type SeedRun = ReturnType<typeof planCopySeed>["runs"][number];

export function namedPerson(name: string | undefined): (typeof demoPeople)[number] {
  const person = demoPeople.find(candidate => candidate[0] === name);
  if (person === undefined) throw new Error(`sample-person-missing: ${String(name)}`);
  return person;
}

function personFor({ run }: SeedRun) {
  const [name, eid, email] = namedPerson(run.displayName);
  return { name, eid, email };
}

export function demoPlan(plan: ReturnType<typeof planCopySeed>): ReturnType<typeof planCopySeed> {
  const runs = plan.runs.map(original => {
    const row = "live" in original || original.state !== "failed" ? original
      : { ...original, run: { ...original.run, displayName: demoSlotPersonName(original) } };
    const observed = new Map(sampleTaskOutputs(row, personFor(row)).map(read => [read.ended.spanPath, observedEvents(row, read)]));
    return { ...row, events: row.events.flatMap((event): SpanEventWire[] =>
      event.t === "span.ended" && event.outcome === "done" ? [...observed.get(event.spanPath) ?? [], event] : [event]) };
  });
  return { ...plan, runs };
}

function sampleSheets({ key, keyField, columns }: z.output<typeof ReadReferenceFieldsRequestSchema>): ReferenceSheet[] {
  if (keyField === undefined) throw new Error("preview-reference-key-field-missing");
  const cells = new Map<string, string>([[keyField, key], ["fullName", "Synthetic Taylor"]]);
  const values = columns.flatMap(field => {
    const value = cells.get(field);
    return value === undefined ? [] : [{ field, value }];
  });
  return [{ source: "Sample reference roster", sheet: "Spring 2026", rows: [{ row: 14, values }] }];
}

function storedComparison(run: RunRecord, { nodeId, writtenAt, value }: Readonly<{ nodeId: string; writtenAt: string; value: JsonValue }>) {
  const { runId, itemId, workflow, attempt, descriptorVersion, contractFingerprint } = run.envelope;
  return RunCheckpointRecordSchema.parse({ runId, itemId, workflowId: workflow, nodeId, attempt,
    claimGeneration: run.claimGeneration, descriptorVersion, contractFingerprint, provenance: [],
    implFingerprint: taskImplFingerprint(CompareReferenceFields), writtenAt,
    output: { schemaHash: deriveSchemaHash(CompareReferenceFields.output, "output"), value },
  });
}

function referenceCheckpoints(row: SeedRun, run: RunRecord) {
  const { workflow, events } = row;
  if (run.lifecycle.state !== "parked-gate") throw new Error("preview-reference-gate-missing");
  const reviewedId = referenceComparisonForGate(run.lifecycle.gateId);
  if (reviewedId === undefined) throw new Error(`preview-reference-comparison-missing: ${workflow.id}`);
  const input = JsonValueSchema.parse(run.input.parsed.value);
  const checkpoints: ReturnType<typeof storedComparison>[] = [];
  let outputs: JsonObject = Object.fromEntries(sampleTaskOutputs(row, personFor(row)).map(read => [read.nodeId, JsonValueSchema.parse(read.output)]));
  let review: true | null = null;
  for (const node of descriptorRuntimeNodes(workflow)) {
    if (node.kind !== "task" || node.uses !== CompareReferenceFields) continue;
    const path = taskSpanPath(run.envelope.traceId, node.id, 1, 1);
    const ended = events.find(event => event.t === "span.ended" && event.kind === "task" && event.outcome === "done" && event.spanPath === path);
    if (ended === undefined) continue;
    const bound = CompareReferenceFields.input.parse(node.bind({ input, outputs }));
    const { output } = compareReferenceCapture(bound, bound.read === null ? null : sampleSheets(bound.read));
    const value = JsonValueSchema.parse(CompareReferenceFields.output.parse(output));
    outputs = { ...outputs, [node.id]: value };
    review = output.review;
    checkpoints.push(storedComparison(run, { nodeId: node.id, writtenAt: ended.ts, value }));
  }
  if (review !== true || checkpoints.at(-1)?.nodeId !== reviewedId) throw new Error(`preview-reference-review-missing: ${workflow.id}`);
  return checkpoints;
}

function previewRun(row: SeedRun) {
  const writeFree = row.write === undefined && !previewsSaves(row.workflow);
  const run = RunRecordSchema.parse({ ...row.run, envelope: { ...row.run.envelope, browserMode: "headless", ...(writeFree ? { dryRun: false } : {}) } });
  return { ...row, run, checkpoints: row.state === "waiting" ? referenceCheckpoints(row, run) : [] };
}

export function previewSeedPlan(plan: ReturnType<typeof planCopySeed>) {
  const runs = plan.runs.map(previewRun);
  const readOnlyWorkflows = [...new Set(runs.flatMap(row => previewsSaves(row.workflow) ? [] : [row.workflow.id]))];
  return { ...plan, runs, notifications: [], readOnlyWorkflows };
}
