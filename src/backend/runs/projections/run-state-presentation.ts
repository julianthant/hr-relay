import type { SubjectCheckpointSource } from "./run-subject-title.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RunRecord } from "../../../models/run/record.js";
import { assertRunStateFactOwner, type createRunStateFacts, type RunAdmissionFact, type RunStepFact } from "../../storage/sqlite/run-state-facts.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";

export interface StepPresentation {
  attempt: number;
  spanPath: string;
  name: string;
  startedAt?: string;
  endedAt?: string;
  outcome?: Extract<RunStepFact, { kind: "step-finished" }>["outcome"];
}

export function runStatePresentation(run: RunRecord, source: Pick<ReturnType<typeof createRunStateFacts>, "list">) {
  let admission: RunAdmissionFact | undefined;
  const steps: StepPresentation[] = [];
  const open = new Map<string, StepPresentation[]>();
  const rows = source.list(run.envelope.runId);
  for (const row of rows) {
    assertRunStateFactOwner(run, row);
    const { fact } = row;
    if (fact.kind === "admitted") {
      if (admission !== undefined) throw new Error("run-state-admission-ambiguous");
      admission = fact;
      continue;
    }
    if (fact.kind === "claimed") continue;
    const key = `${fact.attempt}/${fact.execution}`;
    const pending = open.get(key) ?? [];
    if (fact.kind === "step-started") {
      const step = { attempt: fact.attempt, spanPath: fact.execution, name: fact.name, startedAt: fact.at };
      steps.push(step);
      pending.push(step);
      open.set(key, pending);
    } else {
      let step = pending.pop();
      if (step === undefined) {
        step = { attempt: fact.attempt, spanPath: fact.execution, name: nodeIdOfTaskSpanPath(fact.execution) ?? fact.execution };
        steps.push(step);
      }
      step.endedAt = fact.at;
      step.outcome = fact.outcome;
    }
  }
  return { admission, steps, revision: rows.length };
}

export function replaySourceOf(
  checkpoints: SubjectCheckpointSource,
  authority: RunRecord,
  nodeId: string,
): { attempt: number; claimGeneration?: number } | undefined {
  const { lifecycle } = authority;
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "done") return undefined;
  const stored = checkpoints.latestCheckpoint(
    authority.envelope.workflow,
    authority.envelope.itemId,
    nodeId, authority.envelope.runId,
  );
  if (stored === undefined) return undefined;
  if (stored.runId === authority.envelope.runId) return undefined;
  return {
    attempt: stored.attempt,
    ...(stored.claimGeneration === undefined ? {} : { claimGeneration: stored.claimGeneration }),
  };
}

export function checkpointPresentation(readCheckpoints: () => readonly RunCheckpointRecord[]): SubjectCheckpointSource {
  let latestByNode: Map<string, RunCheckpointRecord> | undefined;
  return {
    latestCheckpoint: (_workflowId, _itemId, nodeId) => {
      if (latestByNode === undefined) {
        latestByNode = new Map();
        for (const checkpoint of readCheckpoints()) {
          const latest = latestByNode.get(checkpoint.nodeId);
          if (latest === undefined || checkpoint.attempt > latest.attempt
            || checkpoint.attempt === latest.attempt && checkpoint.claimGeneration > latest.claimGeneration) {
            latestByNode.set(checkpoint.nodeId, checkpoint);
          }
        }
      }
      return latestByNode.get(nodeId);
    },
  };
}
