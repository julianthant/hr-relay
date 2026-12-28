import { z } from "zod";
import { redactObservedDataPoints } from "../../src/backend/logs/observed-data.js";
import { taskSpanPath } from "../../src/backend/logs/span-emitter.js";
import { SpanEventWireSchema, type SpanEventWire } from "../../src/models/events/span-wire.js";
import { CompareReferenceFields } from "../../src/models/processing/workbooks/reference-fields.js";
import { retainedRunProtectedBindings } from "../../src/models/write-safety/protected-input.js";
import { JsonValueSchema, type JsonObject, type JsonValue } from "../../src/rules/validation/canonical-json.js";
import { RecordedDataPointSchema } from "../../src/rules/workflow/task-provenance.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../src/workflow-kit/workflow.js";
import type { planCopySeed } from "../profiles/seed-copy.js";
import { onboardingOutputs } from "./onboarding-outputs.js";
import { oathSignatureOutputs, onbaseLookupOutputs, personLookupOutputs, transactionLookupOutputs, ucpathCheckOutputs, workStudyOutputs } from "./person-outputs.js";
import { sampleFacts, type SampleOutputs, type SamplePerson } from "./sample-facts.js";
import { separationsOutputs } from "./separations-outputs.js";

type SeedRun = ReturnType<typeof planCopySeed>["runs"][number];
type SeedTask = Pick<SeedRun, "run" | "workflow" | "events">;
type TaskEnd = Extract<SpanEventWire, { t: "span.ended"; kind: "task" }>;
type TaskNode = Extract<ReturnType<typeof descriptorRuntimeNodes>[number], { kind: "task" }>;
export type SampleTaskOutput = Readonly<{ nodeId: string; taskId: TaskNode["uses"]["id"]; ended: TaskEnd; output: JsonObject }>;

const OutputSchema = z.record(z.string(), JsonValueSchema);

const outputsByWorkflow: ReadonlyMap<string, SampleOutputs> = new Map([
  ["person-lookup", personLookupOutputs], ["ucpath-transaction-lookup", transactionLookupOutputs], ["separations", separationsOutputs],
  ["onboarding", onboardingOutputs], ["work-study", workStudyOutputs], ["oath-signature", oathSignatureOutputs],
  ["onbase-lookup", onbaseLookupOutputs], ["ucpath-check", ucpathCheckOutputs],
]);

export function refuseMissingOutput(workflow: AnyWorkflowDescriptor, nodeId: string): void {
  const field = workflow.timeline.flatMap(group => group.operatorFields ?? [])
    .find(({ sources }) => sources.some(source => source.kind === "output" && source.nodeId === nodeId));
  if (field !== undefined) throw new Error(`sample-task-output-missing: ${workflow.id} ${nodeId} shows ${field.label}`);
}

function joinedNothing(events: SeedTask["events"], joinPath: string): boolean {
  return events.some(event => event.t === "span.ended" && event.outcome === "skipped" && event.spanPath.startsWith(joinPath));
}

export function sampleTaskOutputs({ run, workflow, events }: SeedTask, person: SamplePerson): readonly SampleTaskOutput[] {
  const readers = outputsByWorkflow.get(workflow.id) ?? {}, facts = sampleFacts(run, person);
  const ends = new Map(events.flatMap(event => event.t === "span.ended" && event.kind === "task" && event.outcome === "done" ? [[event.spanPath, event] as const] : []));
  const reads: SampleTaskOutput[] = [];
  const outputs: Record<string, JsonValue> = {};
  const input = run.input.parsed.value, protectedInputBindings = retainedRunProtectedBindings(run);
  for (const node of descriptorRuntimeNodes(workflow)) {
    if (node.kind === "child-run" && joinedNothing(events, `${run.envelope.traceId}/${node.id}#join-`)) outputs[node.id] = [];
    if (node.kind !== "task" || node.uses === CompareReferenceFields) continue;
    const ended = ends.get(taskSpanPath(run.envelope.traceId, node.id, 1, 1));
    if (ended === undefined) continue;
    const reader = readers[node.id];
    if (reader === undefined) {
      refuseMissingOutput(workflow, node.id);
      continue;
    }
    const bound = node.uses.input.parse(node.bind({ input, outputs, protectedInputBindings }));
    const output = OutputSchema.parse(node.uses.output.parse(reader(bound, { ...facts, observedAt: ended.ts })));
    outputs[node.id] = output;
    reads.push({ nodeId: node.id, taskId: node.uses.id, ended, output });
  }
  return reads;
}

export function observedEvents({ run }: SeedTask, { nodeId, taskId, ended, output }: SampleTaskOutput): SpanEventWire[] {
  const { ts, workflow, pid, runId, attempt, traceId, spanPath, parentSpanPath } = ended;
  const execution = { runId, traceId, attempt, workflowId: workflow, nodeId, taskId };
  const points = Object.entries(output).map(([field, value]) => RecordedDataPointSchema.parse({ direction: "read", field, value, execution, recordedAt: ts }));
  return [SpanEventWireSchema.parse({ t: "data.observed", ts, workflow, pid, runId, attempt, traceId, spanPath, parentSpanPath, nodeId, taskId,
    observedAt: ts, points: redactObservedDataPoints(taskId, points, { runInput: run.input, spanPath }) })];
}
