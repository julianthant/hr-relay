import type { RunRecord } from "../../../models/run/record.js";
import { keepsEvidenceLeaf } from "../../../models/trust/evidence-classification.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { queueSourcesOf } from "../../../models/workflow/presentation-projections.js";
import { EidSchema } from "../../../rules/identity/ids.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { StoredQueueFactSchema, type RunStepFact, type StoredQueueFact } from "../../storage/sqlite/run-state-facts.js";

type Records = ReadonlyMap<string, RunCheckpointRecord>;
type Detail = AnyWorkflowDescriptor["details"][number];

function valueAt(output: unknown, fieldPath: string): string | null | undefined {
  let value = output;
  for (const part of fieldPath.split(".")) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = Reflect.get(value, part);
  }
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

function provenValue(detail: Detail, records: Records, taskIds: ReadonlyMap<string, string>): string | undefined {
  const sources = queueSourcesOf(detail);
  if (sources.some(({ nodeId }) => records.get(String(nodeId))?.assertion !== undefined)) return undefined;
  for (const { nodeId, fieldPath } of sources) {
    const value = valueAt(records.get(String(nodeId))?.output.value, fieldPath);
    if (value === undefined) continue;
    const taskId = taskIds.get(String(nodeId));
    return value === null || taskId === undefined || !keepsEvidenceLeaf(taskId, fieldPath) ? undefined : value;
  }
  return undefined;
}

function queueFacts(descriptor: AnyWorkflowDescriptor, records: Records, taskIds: ReadonlyMap<string, string>): StoredQueueFact[] {
  return descriptor.details.flatMap(detail => {
    if (detail.queue === undefined) return [];
    const value = provenValue(detail, records, taskIds);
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
  const taskIds = new Map(nodes.flatMap(node => node.kind === "task" ? [[String(node.id), String(node.uses.id)] as const] : []));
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
      const facts = queueFacts(descriptor, proven, taskIds);
      const next = JSON.stringify(facts);
      if (next === recorded) return fact;
      afterCommit(() => { recorded = next; });
      return { ...fact, queueFacts: facts };
    },
  };
}
