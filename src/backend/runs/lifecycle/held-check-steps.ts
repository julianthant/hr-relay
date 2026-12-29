import { CanonicalWriteResolutionTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { checkpointFacts, jsonLeafPaths, sourceFor } from "../provenance/task-provenance.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { readObservationPath, observationLeafPaths, type DataObservationOrigin } from "../../../models/events/data-observation-origin.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { retryingReadPolicies } from "../../../rules/workflow/read-replay.js";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { deriveStableUuid, lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { runtimeNodeLabel } from "../../../workflow-kit/workflow.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { CheckClaim } from "./held-check-replays.js";

type Task = Extract<RuntimeFlowNode, { kind: "task" }>;
type Steps = { executions: Set<string>; repositories: AuthorityRepositories; run: RunRecord; generation: number; lastStep: number; lastEvidence: number;
  events: Map<string, TimelineEventRecord>; retained: Map<string, TimelineEventRecord>; fresh: Set<string>; answer: CheckClaim };

type FactRow = ReturnType<AuthorityRepositories["runStateFacts"]["list"]>[number];
function pairedExecution(start: FactRow, finish: FactRow | undefined, run: RunRecord) {
  const { runId, attempt } = run.envelope;
  if (start.fact.kind !== "step-started" || finish?.fact.kind !== "step-finished" || start.cursor >= finish.cursor
    || start.runId !== runId || finish.runId !== runId || start.fact.attempt !== attempt || finish.fact.attempt !== attempt
    || start.fact.execution !== finish.fact.execution) return undefined;
  return finish.fact;
}

type LastNode = { node: RuntimeFlowNode | undefined; entered: string | undefined; answer: CheckClaim; events: Steps["events"] };

function orderedBefore(steps: FactRow[], last: FactRow, events: Steps["events"]) {
  if (last.fact.kind !== "step-started") return false;
  const at = Date.parse(last.fact.at);
  for (const event of events.values()) {
    if (Date.parse(event.recordedAt) > at || Date.parse(event.occurredAt) > at) return false;
  }
  return steps.every(({ fact, cursor }) => cursor < last.cursor && "execution" in fact && Date.parse(fact.at) <= at);
}

type Transaction = Extract<RuntimeFlowNode, { kind: "transaction" }>;

function preparationBoundary(node: Transaction, end: FactRow | undefined, answer: CheckClaim) {
  return answer.absent && node.onAbsence !== "stay-parked" && node.commit.uses.writeSafety.idempotency.recoveryAbsence.kind !== "unprovable"
    && end?.fact.kind === "step-finished" && end.fact.outcome === "done" ? end.fact.at : undefined;
}

function transactionTail(run: RunRecord, steps: FactRow[], generation: number, { node, entered, answer, events }: LastNode) {
  const { traceId, startAt } = run.envelope;
  if (node?.kind !== "transaction") return false;
  const prefix = `${traceId}/${startAt}/`;
  const index = steps.findIndex(({ fact }) => "execution" in fact && fact.execution.startsWith(prefix));
  if (index < 0) return steps.length % 2 === 0;
  const tail = steps.slice(index);
  const probe = tail[0];
  if (!probe || index % 2 || !orderedBefore(steps.slice(0, index), probe, events)) return false;
  const ordinal = node.commit.uses.id === "ucpath/save-emergency-contact" ? BigInt(generation) * 2n - 1n : generation;
  if (!validRole(run, tail.slice(0, 2), { name: "probe", execution: prefix + "probe#" + String(ordinal) }, { entered, answer })) return false;
  if (tail.length <= 2) return true;
  return afterProbe({ run, generation, answer }, node, tail, prefix);
}

function afterProbe({ run, generation, answer }: Pick<Steps, "run" | "generation" | "answer">, node: Transaction, tail: FactRow[], prefix: string) {
  const after = preparationBoundary(node, tail[1], answer);
  const prepare = { name: "prepare", execution: prefix + "prepare#" + String(generation) };
  if (!after || !validRole(run, tail.slice(2, 4), prepare, { entered: after, answer })) return false;
  if (tail.length <= 4) return true;
  const prepared = preparationBoundary(node, tail[3], answer);
  const commit = { name: "commit", execution: prefix + "commit#" + String(generation) };
  return prepared !== undefined && interruptedCommit(tail.slice(4), answer)
    && validRole(run, tail.slice(4), commit, { entered: prepared, answer });
}

function interruptedCommit(rows: FactRow[], { release, interruptedAt }: CheckClaim) {
  if (rows.length === 1) return release === "interrupted";
  const finish = rows[1]?.fact;
  if (rows.length !== 2 || finish?.kind !== "step-finished" || release === "claimed" || release === "failed-read") return false;
  if (finish.outcome === "failed") return true;
  return finish.outcome === "cancelled" && interruptedAt !== undefined && Date.parse(interruptedAt) <= Date.parse(finish.at);
}

function validRole(run: RunRecord, [start, finish]: FactRow[], role: { name: string; execution: string }, window: Pick<LastNode, "entered" | "answer">) {
  const { entered, answer } = window;
  if (start?.fact.kind !== "step-started" || start.fact.name !== role.name || start.fact.execution !== role.execution
    || start.runId !== run.envelope.runId || start.fact.attempt !== run.envelope.attempt || !answer.running) return false;
  const at = Date.parse(start.fact.at);
  if (!entered || Date.parse(entered) < Date.parse(answer.running) || Date.parse(entered) < Date.parse(answer.requestedAt)) return false;
  if (at < Date.parse(entered) || at > Date.parse(answer.released)) return false;
  return finish ? roleFinished(run, start, finish, answer) : answer.release === "interrupted";
}

function roleFinished(run: RunRecord, start: FactRow, finish: FactRow, answer: CheckClaim) {
  if (start.fact.kind !== "step-started") return false;
  const at = Date.parse(start.fact.at);
  const end = pairedExecution(start, finish, run);
  return end !== undefined && end.notRunReason === null && ["done", "failed", "cancelled"].includes(end.outcome)
    && Date.parse(end.at) >= at && Date.parse(end.at) <= Date.parse(answer.released);
}

function validTail(run: RunRecord, steps: FactRow[], generation: number, last: LastNode) {
  const { node, answer } = last;
  if (answer.release === "failed-read") return failedReadWindow(run, steps, generation, last);
  if (node?.kind === "transaction" && node.id === run.envelope.startAt) {
    return (answer.release !== "not-started" || answer.absent) && transactionTail(run, steps, generation, last);
  }
  if (answer.release === "not-started") return false;
  if (steps.length % 2 === 0) return true;
  return unfinishedRead(run, steps, generation, last);
}

function failedReadWindow(run: RunRecord, steps: FactRow[], generation: number, { entered, events, node, answer }: LastNode) {
  const start = steps.at(-2), end = steps.at(-1);
  if (!answer.absent || node?.kind !== "task" || end?.fact.kind !== "step-finished" || end.fact.outcome !== "failed") return false;
  return entered !== undefined && start?.fact.kind === "step-started" && end.fact.execution.startsWith(`${run.envelope.traceId}/${node.id}#${generation}.`)
    && Date.parse(start.fact.at) <= Date.parse(entered) && Date.parse(entered) <= Date.parse(end.fact.at)
    && orderedBefore(steps.slice(0, -2), start, events);
}

function unfinishedRead(run: RunRecord, steps: FactRow[], generation: number, { node, entered, answer, events }: LastNode) {
  const row = steps.at(-1);
  if (!entered || !answer.absent || answer.release !== "interrupted" || node?.kind !== "task" || row?.fact.kind !== "step-started") return false;
  return row.fact.execution.startsWith(`${run.envelope.traceId}/${node.id}#${generation}.`)
    && Date.parse(row.fact.at) <= Date.parse(entered) && Date.parse(entered) <= Date.parse(answer.released)
    && orderedBefore(steps.slice(0, -1), row, events);
}

export function claimExecutions(repositories: AuthorityRepositories, run: RunRecord, generation: number, last: LastNode) {
  const rows = repositories.runStateFacts.list(run.envelope.runId), claims = rows.filter(row => row.fact.kind === "claimed");
  const first = claims[generation - 1], next = claims[generation];
  if (!first) return undefined;
  const steps = rows.slice(rows.indexOf(first) + 1, next ? rows.indexOf(next) : undefined);
  if (next && (steps.at(-1)?.cursor ?? first.cursor) >= next.cursor) return undefined;
  if (steps.some((row, index) => row.cursor <= (steps[index - 1]?.cursor ?? first.cursor))) return undefined;
  if (!validTail(run, steps, generation, last)) return undefined;
  if (last.node?.kind === "transaction" && last.node.id === run.envelope.startAt
    && !missingResult({ repositories, run, generation, events: last.events }, last.node.id)) return undefined;
  return stepExecutions(run, steps, last.entered === undefined);
}

function stepExecutions(run: RunRecord, steps: FactRow[], beforeEntry: boolean) {
  const seen = new Set<string>(), executions = new Set<string>(), omissions = run.envelope.stepOmissions?.length;
  for (let index = 0; index < steps.length; index += 2) {
    const start = steps[index];
    if (index === steps.length - 1 && start?.fact.kind === "step-started") {
      if (seen.has(start.fact.execution)) return undefined;
      executions.add(start.fact.execution);
      break;
    }
    const end = start && pairedExecution(start, steps[index + 1], run);
    if (!end || seen.has(end.execution)) return undefined;
    seen.add(end.execution);
    if (end.outcome !== "skipped" || end.notRunReason === "step-omitted" || omissions && (beforeEntry || end.notRunReason === "condition-false")) executions.add(end.execution);
  }
  return executions;
}

export function omissionRelease({ repositories, run, generation, answer }: Steps) {
  if (answer.release !== "pause" && answer.release !== "interrupted") return false;
  const runId = run.envelope.runId, version = repositories.lifecycleJournal.claimVersions(runId)[generation - 1];
  if (!version) return false;
  const queued = repositories.lifecycleJournal.runRevisions(runId).findLast(row => row.version < version && row.operation === "transition" && row.state === "queued");
  if (!queued) return false;
  const parsed = CanonicalWriteResolutionTransitionRequestSchema.safeParse(repositories.lifecycleJournal.findRunRevision(runId, queued.version)?.request);
  if (!parsed.success || parsed.data.commandId !== queued.commandId) return false;
  const resolution = parsed.data.writeResolution;
  if (resolution.kind !== "recheck" || resolution.writeIntentId !== answer.writeIntentId || resolution.generation !== answer.intentGeneration) return false;
  const command = repositories.commands.get(resolution.commandId);
  if (!command || command.commandId !== resolution.commandId || command.family !== "run") return false;
  return answer.absent ? command.type === "resolve-write-absent" : command.type === "recheck-write";
}

export function transactionSteps(executions: Set<string>, run: RunRecord, nodeId: string) {
  const prefix = `${run.envelope.traceId}/${nodeId}/`;
  for (const execution of executions) {
    if (execution.startsWith(prefix)) executions.delete(execution);
  }
}

function stepFacts(walk: Steps, node: RuntimeFlowNode, adjacent = false) {
  const { run, generation, repositories } = walk, { runId, traceId, attempt } = run.envelope;
  const execution = taskSpanPath(traceId, node.id, 1, generation), rows = repositories.runStateFacts.list(runId);
  const claims = rows.filter(row => row.fact.kind === "claimed"), start = claims[generation - 1], next = claims[generation];
  if (!start) return undefined;
  const prefix = execution.slice(0, execution.lastIndexOf(".") + 1);
  const facts = rows.filter(row => "execution" in row.fact && row.fact.execution.startsWith(prefix));
  if (facts.some((row, index) => row.runId !== runId || row.cursor <= start.cursor || next && row.cursor >= next.cursor
    || !("execution" in row.fact) || row.fact.attempt !== attempt || row.fact.execution !== taskSpanPath(traceId, node.id, Math.floor(index / 2) + 1, generation))) return undefined;
  const first = facts[0], last = facts.at(-1);
  if (adjacent && first && rows[rows.indexOf(first) - 1]?.cursor !== (walk.lastStep || start.cursor)) return undefined;
  if (first && last && rows.filter(row => row.cursor >= first.cursor && row.cursor <= last.cursor).length !== facts.length) return undefined;
  return facts;
}

export function uncreditedEntry(walk: Steps, node: RuntimeFlowNode, entered: string | undefined, asserted: boolean) {
  const { answer, events } = walk;
  if (!entered || !answer.running || stepFacts(walk, node)?.length !== 0) return false;
  const at = Date.parse(entered);
  if (at < Date.parse(answer.running) || at < Date.parse(answer.requestedAt) || at > Date.parse(answer.released)) return false;
  if (!noLaterStep(walk, at) || !entryEvents(events, node.id, asserted, at)) return false;
  return missingResult(walk, node.id, asserted && events.has(node.id));
}

function entryEvents(events: Steps["events"], nodeId: string, asserted: boolean, at: number) {
  for (const [id, event] of events) {
    if (id === nodeId && asserted) {
      if (event.payload.kind !== "checkpoint-replayed" || Date.parse(event.occurredAt) < at || event.occurredAt !== event.recordedAt) return false;
    } else if (Date.parse(event.recordedAt) > at || Date.parse(event.occurredAt) > at) return false;
  }
  return true;
}

export function noLaterStep({ repositories, run, generation, lastStep }: Steps, at: number) {
  const rows = repositories.runStateFacts.list(run.envelope.runId), claims = rows.filter(row => row.fact.kind === "claimed");
  const first = claims[generation - 1], next = claims[generation];
  if (!first) return false;
  for (const row of rows) {
    if (row.cursor <= first.cursor || next && row.cursor >= next.cursor) continue;
    if (row.cursor > lastStep || !("execution" in row.fact) || Date.parse(row.fact.at) > at) return false;
  }
  return true;
}

function controlPair(walk: Steps, node: RuntimeFlowNode, ordered: boolean) {
  const facts = stepFacts(walk, node, ordered), [start, finish] = facts ?? [];
  if (facts?.length !== 2 || !start || !finish || start.cursor <= walk.lastStep) return undefined;
  const end = pairedExecution(start, finish, walk.run);
  return end && { start, finish, end };
}

export function finishedControl(walk: Steps, node: RuntimeFlowNode, reason?: "operator-asserted" | "condition-false" | "step-omitted", original = false) {
  const ordered = !original && reason !== undefined && (reason !== "condition-false" || Boolean(walk.run.envelope.stepOmissions?.length));
  const pair = controlPair(walk, node, ordered);
  if (!pair) return false;
  const { start, finish, end } = pair;
  if (end.outcome !== (reason ? "skipped" : "done") || end.notRunReason !== (reason ?? null)) return false;
  if (ordered && !omittedPair(walk, node, start, finish)) return false;
  if (!reason && !walk.executions.delete(end.execution)) return false;
  walk.lastStep = finish.cursor;
  return true;
}

function omittedPair(walk: Steps, node: RuntimeFlowNode, start: FactRow, finish: FactRow) {
  if (start.fact.kind !== "step-started" || finish.fact.kind !== "step-finished") return false;
  const name = node.kind === "gate" && finish.fact.notRunReason === "step-omitted" ? node.id : runtimeNodeLabel(node);
  const asserted = finish.fact.notRunReason === "operator-asserted";
  if (start.fact.name !== name || !missingResult(walk, node.id, asserted) || !omittedWindow(walk, start, finish)) return false;
  if (asserted) return true;
  const { runId, workflow, itemId, attempt } = walk.run.envelope;
  if (walk.repositories.runCheckpoints.listByAttempt(workflow, itemId, node.id, attempt).some(row => row.runId === runId)) return false;
  return walk.executions.delete(finish.fact.execution);
}

function omittedWindow(walk: Steps, start: FactRow, finish: FactRow) {
  if (start.fact.kind !== "step-started" || finish.fact.kind !== "step-finished") return false;
  const rows = walk.repositories.runStateFacts.list(walk.run.envelope.runId);
  const prior = walk.lastStep ? rows.find(row => row.cursor === walk.lastStep) : rows.filter(row => row.fact.kind === "claimed")[walk.generation - 1];
  if (!prior || !("at" in prior.fact) || !walk.answer.running) return false;
  const at = Date.parse(start.fact.at), earliest = Math.max(walk.lastEvidence, Date.parse(prior.fact.at), Date.parse(walk.answer.running), Date.parse(walk.answer.requestedAt));
  walk.lastEvidence = at;
  return start.fact.at === finish.fact.at && at >= earliest && at <= Date.parse(walk.answer.released);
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

export function observedRead(walk: Steps, node: Task, record: RunCheckpointRecord, pair: NonNullable<ReturnType<typeof readAttempts>>) {
  if (walk.run.envelope.stepOmissions?.length) {
    const event = walk.events.get(node.id);
    if (!event || !("through" in pair) || Date.parse(event.recordedAt) < Date.parse(record.writtenAt) || Date.parse(event.recordedAt) > pair.through) return false;
    walk.lastEvidence = pair.through;
  }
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

function finalAttempt(answer: CheckClaim, pair: NonNullable<ReturnType<typeof attemptPair>>, retry: boolean, record?: RunCheckpointRecord) {
  if (!record) {
    if (answer.release === "failed-read") return pair.outcome === "failed";
    if (pair.outcome === "cancelled") return answer.release === "pause" || answer.release === "stopped";
    return pair.outcome === "failed" && (retry ? answer.release !== "claimed" : answer.release === "interrupted");
  }
  return pair.outcome === "done" && Date.parse(record.writtenAt) >= pair.from && Date.parse(record.writtenAt) <= pair.through;
}

function unfinishedAttempt(walk: Steps, start: FactRow, after: number, record: RunCheckpointRecord | undefined) {
  if (record || walk.answer.release !== "interrupted" || start.fact.kind !== "step-started" || start.cursor <= walk.lastStep
    || Date.parse(start.fact.at) < after || !walk.executions.delete(start.fact.execution)) return undefined;
  walk.lastStep = start.cursor;
  return { execution: start.fact.execution, from: Date.parse(start.fact.at), outcome: "unfinished" as const };
}

function readStart(row: FactRow | undefined, node: Task) {
  return row?.fact.kind === "step-started" && row.fact.name === (node.label ?? node.uses.title) ? row : undefined;
}

function readLimit(node: Task) {
  return retryingReadPolicies().find(task => task.contract === node.uses)?.retry.attempts ?? 1;
}

export function readAttempts(walk: Steps, node: Task, observed: string[], record: RunCheckpointRecord | undefined) {
  const facts = stepFacts(walk, node, Boolean(walk.run.envelope.stepOmissions?.length));
  if (!facts?.length || !walk.answer.running) return undefined;
  const count = Math.ceil(facts.length / 2), attempts = readLimit(node);
  if (count > attempts) return undefined;
  let after = walk.lastEvidence;
  for (let i = 0; i < count; i++) {
    const start = readStart(facts[i * 2], node);
    if (!start || observed.shift() !== node.id) return undefined;
    if (i * 2 + 1 === facts.length) return unfinishedAttempt(walk, start, after, record);
    const pair = attemptPair(walk, facts, i, after);
    if (!pair) return undefined;
    if (i + 1 === count) {
      if (!finalAttempt(walk.answer, pair, count < attempts, record)) return undefined;
      return pair;
    }
    if (pair.outcome !== "failed") return undefined;
    after = pair.through;
  }
  return undefined;
}

function missingResult({ repositories, run, generation, events }: Pick<Steps, "repositories" | "run" | "generation" | "events">, nodeId: string, replayedAssertion = false) {
  const { runId, workflow, itemId, attempt } = run.envelope;
  const key = { runId, nodeId, claimGeneration: generation };
  const checkpoint = { ...key, workflowId: workflow, itemId, attempt };
  if (repositories.timelineEvents.get(deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(checkpoint)))) return false;
  if (repositories.runCheckpoints.get(checkpoint)) return false;
  return replayedAssertion || !events.has(nodeId) && !repositories.timelineEvents.get(lifecycleCommandId("timeline-checkpoint-replayed", key));
}

export function interruptedRead(walk: Steps, node: Task, execution: string) {
  const { repositories, run, generation, fresh } = walk;
  const { runId, workflow, itemId, attempt } = run.envelope;
  if (!missingResult(walk, node.id)) return false;
  if (!lastReadStep(walk, execution)) return false;
  return repositories.runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt)
    .every(record => record.claimGeneration !== generation || fresh.has(record.nodeId));
}

function lastReadStep(walk: Steps, execution: string) {
  const rows = walk.repositories.runStateFacts.list(walk.run.envelope.runId);
  const next = rows.filter(row => row.fact.kind === "claimed")[walk.generation];
  const last = rows.filter(row => !next || row.cursor < next.cursor).slice(-2);
  const final = last.at(-1);
  if (final?.cursor !== walk.lastStep) return false;
  const start = final.fact.kind === "step-started" ? final : last[0];
  return start?.fact.kind === "step-started" && start.fact.execution === execution;
}
