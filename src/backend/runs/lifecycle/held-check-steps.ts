import { checkpointFacts, jsonLeafPaths, sourceFor } from "../provenance/task-provenance.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { readObservationPath, observationLeafPaths, type DataObservationOrigin } from "../../../models/events/data-observation-origin.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { retryingReads } from "./held-check-retry.js";
import { shouldRetryTaskFailure } from "../../runtime/policies/task-retry.js";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { deriveStableUuid, lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { CheckClaim } from "./held-check-replays.js";

type Task = Extract<RuntimeFlowNode, { kind: "task" }>;
type Steps = { executions: Set<string>; repositories: AuthorityRepositories; run: RunRecord; generation: number; lastStep: number;
  events: Map<string, TimelineEventRecord>; retained: Map<string, TimelineEventRecord>; fresh: Set<string>; answer: CheckClaim };

type FactRow = ReturnType<AuthorityRepositories["runStateFacts"]["list"]>[number];

function pairedExecution(start: FactRow, finish: FactRow | undefined, run: RunRecord) {
  const { runId, attempt } = run.envelope;
  if (start.fact.kind !== "step-started" || finish?.fact.kind !== "step-finished" || start.cursor >= finish.cursor
    || start.runId !== runId || finish.runId !== runId || start.fact.attempt !== attempt || finish.fact.attempt !== attempt
    || start.fact.execution !== finish.fact.execution) return undefined;
  return finish.fact;
}

type Probe = { execution: string; entered: string; released: string; events: Steps["events"] };

function unfinishedProbe(run: RunRecord, steps: FactRow[], probe: Probe | undefined) {
  const last = steps.at(-1);
  const { runId, attempt, traceId, startAt } = run.envelope;
  if (!probe || last?.runId !== runId || last.fact.kind !== "step-started" || last.fact.attempt !== attempt
    || last.fact.name !== "probe" || last.fact.execution !== probe.execution) return false;
  const at = Date.parse(last.fact.at);
  if (at < Date.parse(probe.entered) || at > Date.parse(probe.released)) return false;
  for (const event of probe.events.values()) {
    if (Date.parse(event.recordedAt) > at || Date.parse(event.occurredAt) > at) return false;
  }
  return steps.slice(0, -1).every(({ fact, cursor }) => cursor < last.cursor && "execution" in fact
    && !fact.execution.startsWith(`${traceId}/${startAt}/`) && Date.parse(fact.at) <= at);
}

export function claimExecutions(repositories: AuthorityRepositories, run: RunRecord, generation: number, probe: Probe | undefined) {
  const rows = repositories.runStateFacts.list(run.envelope.runId);
  const claims = rows.filter(row => row.fact.kind === "claimed");
  const first = claims[generation - 1], next = claims[generation];
  if (!first) return undefined;
  const steps = rows.filter(row => row.cursor > first.cursor && (!next || row.cursor < next.cursor));
  if (steps.length % 2) {
    if (!unfinishedProbe(run, steps, probe)) return undefined;
    steps.pop();
  }
  const seen = new Set<string>();
  const executions = new Set<string>();
  for (let index = 0; index < steps.length; index += 2) {
    const start = steps[index];
    const end = start && pairedExecution(start, steps[index + 1], run);
    if (!end || seen.has(end.execution)) return undefined;
    seen.add(end.execution);
    if (end.outcome !== "skipped") executions.add(end.execution);
  }
  return executions;
}

export function transactionSteps(executions: Set<string>, run: RunRecord, nodeId: string) {
  const prefix = `${run.envelope.traceId}/${nodeId}/`;
  for (const execution of executions) {
    if (execution.startsWith(prefix)) executions.delete(execution);
  }
}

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
  if (!reason && !walk.executions.delete(end.execution)) return false;
  walk.lastStep = finish.cursor;
  return true;
}

type Rows = NonNullable<ReturnType<typeof stepFacts>>;

function attemptPair(walk: Steps, facts: Rows, index: number, after: number) {
  const start = facts[index * 2], end = facts[index * 2 + 1];
  if (start?.fact.kind !== "step-started" || end?.fact.kind !== "step-finished"
    || start.cursor <= walk.lastStep || end.cursor <= start.cursor || end.fact.notRunReason !== null) return undefined;
  const from = Date.parse(start.fact.at), through = Date.parse(end.fact.at);
  if (from < after || through < from || through > Date.parse(walk.answer.released)) return undefined;
  if (!walk.executions.delete(end.fact.execution)) return undefined;
  walk.lastStep = end.cursor;
  return { from, through, outcome: end.fact.outcome, execution: end.fact.execution };
}

export function observedRead(walk: Steps, node: Task, record: RunCheckpointRecord, pair: NonNullable<ReturnType<typeof attemptPair>>) {
  return observedFacts(node, record, pair.from) && observedOrigins(walk, node, record, pair.execution);
}

function observedFacts(node: Task, record: RunCheckpointRecord, from: number) {
  const paths = jsonLeafPaths(record.output.value);
  const facts = new Map(record.provenance.map(fact => [String(fact.path), fact]));
  if (facts.size !== paths.length || facts.size !== record.provenance.length) return false;
  return paths.every(path => {
    const fact = facts.get(path);
    if (!fact || fact.source !== sourceFor(path, node.uses.provenance) || fact.correctedAt || fact.supersedes) return false;
    const observed = Date.parse(fact.observedAt);
    return observed >= from && observed <= Date.parse(record.writtenAt)
      && (fact.source === "live" ? fact.originalObservedAt === fact.observedAt : node.dependsOn.length > 0 && Date.parse(fact.originalObservedAt) <= observed);
  });
}

function dependencyOrigin(walk: Steps, node: Task, origin: DataObservationOrigin, value: string) {
  return node.dependsOn.some(id => {
    const payload = (walk.events.get(id) ?? walk.retained.get(id))?.payload;
    if (payload?.kind !== "checkpoint-recorded" && payload?.kind !== "checkpoint-replayed") return false;
    const source = walk.repositories.runCheckpoints.get(payload.checkpoint);
    if (!source || source.assertion || typeof checkpointFacts(walk.run.envelope.workflow, source) === "string") return false;
    return source.observationOrigins?.some(entry =>
      canonicalJsonStringify(entry.origin) === canonicalJsonStringify(origin)
      && canonicalJsonStringify(readObservationPath(source.output.value, entry.path)) === value);
  });
}

function observedOrigins(walk: Steps, node: Task, record: RunCheckpointRecord, execution: string) {
  const origins = record.observationOrigins;
  if (!origins) return false;
  const leaves = observationLeafPaths(record.output.value);
  const byPath = new Map(origins.map(entry => [JSON.stringify(entry.path), entry.origin]));
  if (byPath.size !== leaves.length || origins.length !== leaves.length) return false;
  return leaves.every(path => {
    const origin = byPath.get(JSON.stringify(path));
    if (!origin) return false;
    const value = canonicalJsonStringify(readObservationPath(record.output.value, path));
    if (origin.nodeId !== node.id) return dependencyOrigin(walk, node, origin, value);
    const address = [...origin.field.split("."), ...origin.path];
    const source = byPath.get(JSON.stringify(address));
    return origin.runId === record.runId && origin.attempt === record.attempt && origin.taskId === node.uses.id && origin.spanPath === execution
      && source !== undefined && canonicalJsonStringify(source) === canonicalJsonStringify(origin)
      && canonicalJsonStringify(readObservationPath(record.output.value, address)) === value;
  });
}

function finalAttempt(pair: NonNullable<ReturnType<typeof attemptPair>>, retry: boolean, record?: RunCheckpointRecord) {
  if (!record) return pair.outcome === "cancelled" || pair.outcome === "failed" && retry;
  return pair.outcome === "done" && Date.parse(record.writtenAt) >= pair.from && Date.parse(record.writtenAt) <= pair.through;
}

export function readAttempts(walk: Steps, node: Task, observed: string[], record: RunCheckpointRecord | undefined) {
  const facts = stepFacts(walk, node);
  if (!facts?.length || facts.length % 2 || !walk.answer.running) return undefined;
  const count = facts.length / 2;
  const attempts = retryingReads().find(task => task.contract === node.uses)?.impl.retry?.attempts ?? 1;
  if (count > attempts) return undefined;
  let after = Date.parse(walk.answer.running);
  for (let i = 0; i < count; i++) {
    const pair = attemptPair(walk, facts, i, after);
    if (!pair || observed.shift() !== node.id) return undefined;
    if (i + 1 === count) {
      if (!finalAttempt(pair, shouldRetryTaskFailure(true, count, attempts), record)) return undefined;
      return pair;
    }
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
