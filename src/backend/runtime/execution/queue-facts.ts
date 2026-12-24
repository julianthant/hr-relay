import type { RunRecord } from "../../../models/run/record.js";
import { keepsEvidenceLeaf } from "../../../models/trust/evidence-classification.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { queueSourcesOf } from "../../../models/workflow/presentation-projections.js";
import { EidSchema } from "../../../rules/identity/ids.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { StoredQueueFactSchema, type RunStepFact, type StoredQueueFact } from "../../storage/sqlite/run-state-facts.js";

type Records = ReadonlyMap<string, RunCheckpointRecord>;
type Tasks = ReadonlyMap<string, Extract<RuntimeFlowNode, { kind: "task" }>>;
type Detail = AnyWorkflowDescriptor["details"][number];

function valueAt(output: unknown, fieldPath: string): string | null | undefined {
  let value = output;
  for (const part of fieldPath.split(".")) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = Reflect.get(value, part);
  }
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

function restsOnTypedValue(nodeId: string, records: Records, tasks: Tasks): boolean {
  if (records.get(nodeId)?.assertion !== undefined) return true;
  const task = tasks.get(nodeId);
  return task?.uses.provenance.default === "derived" && task.dependsOn.some(source => restsOnTypedValue(String(source), records, tasks));
}

function provenValue(detail: Detail, records: Records, tasks: Tasks): string | undefined {
  for (const { nodeId, fieldPath, provenWhen } of queueSourcesOf(detail)) {
    const id = String(nodeId);
    const output = records.get(id)?.output.value;
    const value = valueAt(output, fieldPath);
    if (value === undefined || restsOnTypedValue(id, records, tasks)) continue;
    if (value === null || provenWhen !== undefined && valueAt(output, provenWhen.fieldPath) !== provenWhen.equals) return undefined;
    const task = tasks.get(id);
    return task === undefined || !keepsEvidenceLeaf(String(task.uses.id), fieldPath) ? undefined : value;
  }
  return undefined;
}

function queueFacts(descriptor: AnyWorkflowDescriptor, records: Records, tasks: Tasks): StoredQueueFact[] {
  return descriptor.details.flatMap(detail => {
    if (detail.queue === undefined) return [];
    const value = provenValue(detail, records, tasks);
    if (detail.display === "eid" && !EidSchema.safeParse(value).success) return [];
    const fact = StoredQueueFactSchema.safeParse({ key: detail.key, value });
    return fact.success ? [fact.data] : [];
  });
}

export function createQueueFactRecorder({ descriptor, initial, nodes, afterCommit }: Readonly<{
  descriptor: AnyWorkflowDescriptor;
  initial: RunRecord;
  nodes: readonly RuntimeFlowNode[];
  afterCommit: (publish: () => void) => void;
}>) {
  const withheld = initial.input.parsed.protectedBindings.some(binding => binding.inputPath !== "timekeeperName");
  const tasks: Tasks = new Map(nodes.flatMap(node => node.kind === "task" ? [[String(node.id), node] as const] : []));
  let records: Records = new Map();
  let finishing: RunCheckpointRecord | undefined;
  let recorded = "[]";
  return {
    bindQueueRecords: (next: Records): void => { records = next; },
    finishWithRecord: (record: RunCheckpointRecord, finish: () => void): void => {
      finishing = record;
      try { finish(); }
      finally { finishing = undefined; }
    },
    withQueueFacts: (fact: RunStepFact): RunStepFact => {
      if (fact.kind !== "step-finished" || withheld) return fact;
      const proven = finishing === undefined ? records : new Map(records).set(String(finishing.nodeId), finishing);
      const facts = queueFacts(descriptor, proven, tasks);
      const next = JSON.stringify(facts);
      if (next === recorded) return fact;
      afterCommit(() => { recorded = next; });
      return { ...fact, queueFacts: facts };
    },
  };
}
