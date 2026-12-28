import type { RunRecord } from "../../../models/run/record.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { RetryPolicySchema } from "../../../models/sessions/session.js";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { deriveStableUuid, lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { CheckClaim } from "./held-check-replays.js";

type Task = Extract<RuntimeFlowNode, { kind: "task" }>;
type Steps = { repositories: AuthorityRepositories; run: RunRecord; generation: number; lastStep: number;
  events: Map<string, TimelineEventRecord>; fresh: Set<string>; answer: CheckClaim };

function stepFacts(walk: Steps, node: RuntimeFlowNode) {
  const { run, generation, repositories } = walk;
  const { runId, traceId, attempt } = run.envelope;
  const execution = taskSpanPath(traceId, node.id, 1, generation);
  const rows = repositories.runStateFacts.list(runId);
  const claims = rows.filter(row => row.fact.kind === "claimed");
  const start = claims[generation - 1];
  if (!start) return undefined;
  const next = claims[generation];
  const prefix = execution.slice(0, execution.lastIndexOf(".") + 1);
  const facts = rows.filter(row => "execution" in row.fact && row.fact.execution.startsWith(prefix));
  if (facts.some((row, index) => row.runId !== runId || row.cursor <= start.cursor || next && row.cursor >= next.cursor
    || !("execution" in row.fact) || row.fact.attempt !== attempt || row.fact.execution !== taskSpanPath(traceId, node.id, Math.floor(index / 2) + 1, generation))) return undefined;
  const first = facts[0], last = facts.at(-1);
  if (first && last && rows.filter(row => row.cursor >= first.cursor && row.cursor <= last.cursor).length !== facts.length) return undefined;
  return facts;
}

export function finishedControl(walk: Steps, node: RuntimeFlowNode, reason?: "operator-asserted" | "condition-false") {
  const facts = stepFacts(walk, node);
  if (!facts) return false;
  const [start, finish] = facts;
  if (facts.length !== 2 || !start || !finish || start.cursor <= walk.lastStep || finish.cursor <= start.cursor || start.fact.kind !== "step-started") return false;
  const end = finish.fact;
  if (end.kind !== "step-finished" || end.outcome !== (reason ? "skipped" : "done") || end.notRunReason !== (reason ?? null)) return false;
  walk.lastStep = finish.cursor;
  return true;
}

function permittedAttempts(count: number) {
  return RetryPolicySchema.shape.attempts.safeParse(count).success;
}

type Rows = NonNullable<ReturnType<typeof stepFacts>>;

function attemptPair(walk: Steps, facts: Rows, index: number, after: number) {
  const start = facts[index * 2], end = facts[index * 2 + 1];
  if (start?.fact.kind !== "step-started" || end?.fact.kind !== "step-finished"
    || start.cursor <= walk.lastStep || end.cursor <= start.cursor || end.fact.notRunReason !== null) return undefined;
  const from = Date.parse(start.fact.at), through = Date.parse(end.fact.at);
  if (from < after || through < from || through > Date.parse(walk.answer.released)) return undefined;
  walk.lastStep = end.cursor;
  return { from, through, outcome: end.fact.outcome, execution: end.fact.execution };
}

function finalAttempt(pair: NonNullable<ReturnType<typeof attemptPair>>, count: number, record?: RunCheckpointRecord) {
  if (!record) return pair.outcome === "cancelled" || pair.outcome === "failed" && permittedAttempts(count + 1);
  return pair.outcome === "done" && Date.parse(record.writtenAt) >= pair.from && Date.parse(record.writtenAt) <= pair.through;
}

export function readAttempts(walk: Steps, node: Task, observed: string[], record: RunCheckpointRecord | undefined) {
  const facts = stepFacts(walk, node);
  if (!facts?.length || facts.length % 2 || !walk.answer.running) return undefined;
  const count = facts.length / 2;
  if (count !== 1 && !permittedAttempts(count)) return undefined;
  let after = Date.parse(walk.answer.running);
  for (let i = 0; i < count; i++) {
    const pair = attemptPair(walk, facts, i, after);
    if (!pair || observed.shift() !== node.id) return undefined;
    if (i + 1 === count) return finalAttempt(pair, count, record) ? pair.execution : undefined;
    if (pair.outcome !== "failed") return undefined;
    after = pair.through;
  }
  return undefined;
}

export function interruptedRead(walk: Steps, node: Task, execution: string) {
  const { repositories, run, generation, events, fresh } = walk;
  const { runId, workflow, itemId, attempt } = run.envelope;
  const key = { runId, nodeId: node.id, claimGeneration: generation };
  const checkpoint = { ...key, workflowId: workflow, itemId, attempt };
  if (repositories.timelineEvents.get(deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(checkpoint)))) return false;
  if (events.has(node.id) || repositories.timelineEvents.get(lifecycleCommandId("timeline-checkpoint-replayed", key))
    || repositories.runCheckpoints.get(checkpoint)) return false;
  const rows = repositories.runStateFacts.list(runId);
  const next = rows.filter(row => row.fact.kind === "claimed")[generation];
  const last = rows.filter(row => !next || row.cursor < next.cursor).slice(-2);
  if (last[1]?.cursor !== walk.lastStep || last[0]?.fact.kind !== "step-started"
    || last[0].fact.execution !== execution) return false;
  return repositories.runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt)
    .every(record => record.claimGeneration !== generation || fresh.has(record.nodeId));
}
