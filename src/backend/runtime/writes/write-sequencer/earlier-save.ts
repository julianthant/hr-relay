import type { RunRecord } from "../../../../models/run/record.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { RunContinuationRefusedError } from "../../../storage/sqlite/run-continuation.js";
import type { WriteSequencerContext } from "../../execution/run-execution-write.js";
import type { WriteSequencerRepositories } from "./write-sequencer-ports.js";

type Repositories = Pick<WriteSequencerRepositories, "runs" | "writeIntents">;

function linkedRun({ runs }: Repositories, runId: string, visited: Set<string>): RunRecord {
  const run = runs.get(runId);
  if (run === undefined || run.envelope.runId !== runId || visited.has(runId)) {
    throw new RunContinuationRefusedError("run-continuation-source-unavailable");
  }
  visited.add(runId);
  return run;
}

function earlierRuns(repositories: Repositories, run: RunRecord) {
  const { runs } = repositories;
  const candidates = new Set<string>();
  const visited = new Set<string>([run.envelope.runId]);
  let owner = run;
  for (;;) {
    const { workflow, itemId, runId, parent } = owner.envelope;
    for (const other of runs.listByItem({ workflow, itemId })) {
      if (other.envelope.runId !== runId) candidates.add(other.envelope.runId);
    }
    if (parent === undefined) break;
    owner = linkedRun(repositories, parent.runId, visited);
  }
  for (;;) {
    const sourceId = owner.envelope.sourceBound?.source.runId ?? owner.envelope.retryOf;
    if (sourceId === undefined) break;
    const source = linkedRun(repositories, sourceId, visited);
    if (source.envelope.workflow !== owner.envelope.workflow) throw new RunContinuationRefusedError("run-continuation-source-unavailable");
    candidates.add(sourceId);
    owner = source;
  }
  return candidates;
}

export function requireEarlierSavesSettled(repositories: Repositories, context: WriteSequencerContext): void {
  const { run, node } = context;
  const candidates = earlierRuns(repositories, run);
  for (const runId of candidates) {
    if (runId === run.envelope.runId) continue;
    const save = repositories.writeIntents.listByRun(runId).find(intent => intent.status === "parked" || intent.status === "attempting");
    if (save !== undefined) {
      throw new TaskError(node.commit.uses.id, "EARLIER_SAVE_UNRESOLVED", "An earlier save is still unresolved.",
        { earlierWriteIntentId: save.writeIntentId });
    }
    for (const child of repositories.runs.listChildren(runId)) candidates.add(child.envelope.runId);
  }
}
