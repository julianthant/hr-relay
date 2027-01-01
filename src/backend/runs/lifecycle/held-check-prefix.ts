import { behindSettledWork, readsForNextSave, refreshDependency } from "../../../rules/workflow/read-replay.js";
import { heldGateSettlement } from "./held-check-gates.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { timelineCheckpointReference, type TimelineEventRecord } from "../../../models/events/timeline.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import { REFERENCE_CHECK_ID, REFERENCE_LOOKUP_NODE } from "../../../models/processing/workbooks/reference-fields.js";
import { auditCheckpointFreshness, loadCheckpoint, checkpointRecordKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { evaluateNodeCondition } from "../../../models/workflow/node-condition.js";
import { planStepOmissions, type StepOmissionPlan } from "../../../models/workflow/step-omission.js";
import { stepOmissionGraphView } from "../start/step-selection.js";
import { jsonLeafPaths } from "../provenance/task-provenance.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { noLaterStep, omissionRelease, claimExecutions, transactionSteps, uncreditedEntry, finishedControl, interruptedRead, observedRead, readAttempts } from "./held-check-steps.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { continuationEvidenceDigest, readContinuationGate } from "../../storage/sqlite/run-continuation.js";
import { AuthenticatedRunContinuation } from "../../storage/sqlite/run-continuation-delegation.js";
import { checkHistory, retainedValue, selectedRecord, type CheckAnswer, type CheckClaim } from "./held-check-replays.js";

export type { CheckAnswer };
type Task = Extract<RuntimeFlowNode, { kind: "task" }>;
type Walk = { entries: Prefix["entries"]; executions: Set<string>; answer: CheckClaim; events: Map<string, TimelineEventRecord>;
  retained: Map<string, TimelineEventRecord>; outputs: Map<string, JsonValue>; conditions: Set<string>;
  entered: string | undefined; pending: number; omissions: StepOmissionPlan; fresh: Set<string>; lastStep: number; lastEvidence: number;
  repositories: AuthorityRepositories; run: RunRecord; generation: number; descriptor: AnyWorkflowDescriptor };
type Needed = ReturnType<typeof requiredReads>;
type Prefix = { parked: boolean; answer: CheckClaim; generation: number; entries: readonly { id: string; at: string }[] };
type Branch = Extract<RuntimeFlowNode, { kind: "branch" }>;

function replay(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "task" | "transaction" }>) {
  const value = retainedValue(walk, node, taskScope(walk, node), walk.omissions.asserted.get(node.id)?.step);
  if (value !== undefined) walk.outputs.set(node.id, value);
  return value !== undefined;
}

function branchPath(walk: Walk, node: Branch, skipped: Set<string>) {
  if (!finishedControl(walk, node) || node.dependsOn.some(id => !walk.outputs.has(id) && !walk.conditions.has(id))) return false;
  const selected = node.choose(taskScope(walk, node));
  if (!Object.hasOwn(node.cases, selected)) return false;
  walk.outputs.set(node.id, { selected });
  for (const [key, targets] of Object.entries(node.cases)) {
    if (key !== selected) targets.forEach(id => skipped.add(id));
  }
  return true;
}

function retainedChild({ repositories, run, executions }: Walk, node: Extract<RuntimeFlowNode, { kind: "child-run" }>) {
  if (node.await !== "terminal") return false;
  const { runId, traceId, attempt } = run.envelope;
  const evidence = AuthenticatedRunContinuation.authenticate(repositories, run.envelope).dependency(node.id, node.edgeId);
  if (!evidence || evidence.parentRunId !== runId || evidence.manifest.join !== node.join || evidence.manifest.cardinality !== node.cardinality
    || canonicalJsonStringify(evidence.manifest.policy) !== canonicalJsonStringify(node.policy)
    || evidence.children.some(child => child.run.envelope.workflow !== node.target.id || child.run.envelope.dryRun)) return false;
  const execution = `${traceId}/${node.id}#join-${evidence.manifest.manifestId}`;
  executions.delete(execution);
  return repositories.runStateFacts.list(runId).some(({ fact }) => fact.kind === "step-finished" && fact.attempt === attempt
    && fact.execution === execution && fact.outcome === (evidence.manifest.children.length ? "done" : "skipped"));
}

function unboundLookup({ descriptor, run }: Walk, node: RuntimeFlowNode) {
  return node.id === REFERENCE_LOOKUP_NODE && descriptor.workbookCheck?.id === REFERENCE_CHECK_ID
    && !runWorkbookReferenceTypeIds(run.input.workbookReferences).includes(REFERENCE_CHECK_ID);
}

function prerequisite(walk: Walk, node: RuntimeFlowNode, skipped: Set<string>) {
  if (node.kind === "branch") return branchPath(walk, node, skipped) ? node.id : undefined;
  if (node.kind === "parallel") return finishedControl(walk, node) ? node.id : undefined;
  if (node.kind !== "child-run" || !retainedChild(walk, node)) return undefined;
  return descriptorRuntimeNodes(walk.descriptor).find(candidate => candidate.kind === "parallel" && candidate.branches.some(branch => branch.nodes.includes(node.id)))?.id ?? node.id;
}

function conditionSkip(walk: Walk, node: RuntimeFlowNode, planned = true) {
  if (walk.events.has(node.id) || walk.retained.has(node.id)) return false;
  if (planned && walk.answer.continuation && walk.run.envelope.stepOmissions?.length && !finishedControl(walk, node, "condition-false")) return false;
  walk.conditions.add(node.id);
  return true;
}

function retainedGate(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "gate" }>) {
  const { repositories, run } = walk, gate = readContinuationGate(repositories, run.envelope, node.id);
  if (node.resolvedBy === "operator" && node.when && !evaluateNodeCondition(node.when, taskScope(walk, node))) return !gate && conditionSkip(walk, node);
  if (!gate || !heldGateSettlement(walk, node, gate)) return false;
  walk.outputs.set(node.id, gate.result.value);
  return true;
}

function taskScope(walk: Walk, node: RuntimeFlowNode) {
  const { run } = walk, outputs: Record<string, JsonValue> = {};
  for (const id of node.dependsOn) {
    const value = walk.outputs.get(id);
    if (value !== undefined) outputs[id] = value;
  }
  const asserted = node.dependsOn.filter(id => outputs[id] !== undefined && walk.omissions.asserted.has(id));
  return { input: run.input.parsed.value, outputs, references: runWorkbookReferenceTypeIds(run.input.workbookReferences),
    protectedInputBindings: retainedRunProtectedBindings(run), ...(asserted.length ? { asserted } : {}) };
}

function recordedTask(walk: Walk, node: Task, record: RunCheckpointRecord) {
  const { repositories, run } = walk, { runId, workflow, itemId, attempt, descriptorVersion, contractFingerprint } = run.envelope;
  if (record.runId !== runId || record.workflowId !== workflow || record.itemId !== itemId || record.attempt !== attempt || record.nodeId !== node.id
    || canonicalJsonStringify(record.output.protectedBindings ?? []) !== canonicalJsonStringify(retainedRunProtectedBindings(run))
    || !loadCheckpoint(record, { descriptorVersion, contractFingerprint, implFingerprint: taskImplFingerprint(node.uses),
      outputSchemaHash: deriveSchemaHash(node.uses.output, "output") }, node.uses.output).found) return false;
  const stored = repositories.runCheckpoints.get(record);
  return stored !== undefined && canonicalJsonStringify(stored) === canonicalJsonStringify(record) && recordedEvent(walk, record);
}

function recordedEvent({ repositories, run, answer, generation, events }: Walk, record: RunCheckpointRecord) {
  const { runId, workflow, attempt } = run.envelope;
  const eventId = deriveStableUuid("timeline-checkpoint-recorded", checkpointRecordKey(record));
  const event = repositories.timelineEvents.get(eventId);
  if (event?.eventId !== eventId || event.source.kind !== "native") return false;
  const { payload } = event;
  if (generation === record.claimGeneration) {
    const listed = events.get(record.nodeId);
    if (!listed || canonicalJsonStringify(listed) !== canonicalJsonStringify(event)) return false;
  } else if (Date.parse(event.recordedAt) > Date.parse(answer.fencedAt)) return false;
  return payload.kind === "checkpoint-recorded" && payload.runId === runId && payload.workflow === workflow
    && payload.attempt === attempt && payload.claimGeneration === record.claimGeneration && event.occurredAt === record.writtenAt
    && canonicalJsonStringify(payload.checkpoint) === canonicalJsonStringify(timelineCheckpointReference(record));
}

function assertionRecord(walk: Walk, node: Task, step: string) {
  const { repositories, run: { envelope: { workflow, itemId, attempt, runId } }, generation, answer } = walk;
  const rows = repositories.runCheckpoints.listByAttempt(workflow, itemId, node.id, attempt)
    .filter(record => record.runId === runId && record.claimGeneration <= generation);
  const original = rows[0];
  if (rows.length !== 1 || !original || original.claimGeneration >= generation || !recordedTask(walk, node, original)
    || Date.parse(original.writtenAt) > Date.parse(answer.fencedAt) || !selectedRecord(walk, node, step)) return undefined;
  return finishedControl({ ...walk, generation: original.claimGeneration, lastStep: 0 }, node, "operator-asserted", true) ? original : undefined;
}

function provedAssertion(walk: Walk, node: Task) {
  const assertion = walk.omissions.asserted.get(node.id), original = assertion && assertionRecord(walk, node, assertion.step);
  if (!assertion || !original?.assertion || original.assertion.step !== assertion.step) return false;
  const { assertedAt } = original.assertion;
  if (Date.parse(assertedAt) > Date.parse(original.writtenAt)) return false;
  const parsed = node.uses.output.safeParse(assertion.produce({ facts: assertion.facts, assertedAt, scope: taskScope(walk, node) }));
  if (!parsed.success || canonicalJsonStringify(parsed.data) !== canonicalJsonStringify(original.output.value)) return false;
  const provenance = jsonLeafPaths(JsonValueSchema.parse(parsed.data)).map(path => ({ path, source: "operator", observedAt: assertedAt, originalObservedAt: assertedAt }));
  return canonicalJsonStringify(provenance) === canonicalJsonStringify(original.provenance);
}

function freshTask(walk: Walk, node: Task, observed: string[]) {
  const { run: { envelope: { runId, workflow, itemId, attempt } }, generation, repositories } = walk;
  const rows = repositories.runCheckpoints.listByAttempt(workflow, itemId, node.id, attempt)
    .filter(record => record.runId === runId && record.claimGeneration === generation);
  if (node.when && !evaluateNodeCondition(node.when, taskScope(walk, node))) {
    return !rows.length && conditionSkip(walk, node, false) && finishedControl(walk, node, "condition-false");
  }
  if (rows.length > 1 || !selectedRecord(walk, node)) return false;
  const pair = readAttempts(walk, node, observed, rows[0]);
  if (!pair) return false;
  if (!rows.length) return !observed.length && !walk.pending && interruptedRead(walk, node, pair.execution);
  return completedRead(walk, node, rows[0], pair);
}

function completedRead(walk: Walk, node: Task, record: RunCheckpointRecord | undefined, pair: NonNullable<ReturnType<typeof readAttempts>>) {
  if (!record || record.assertion || Date.parse(record.writtenAt) < Date.parse(walk.answer.requestedAt)
    || !recordedTask(walk, node, record) || !observedRead(walk, node, record, pair)) return false;
  walk.outputs.set(node.id, record.output.value);
  walk.fresh.add(node.id);
  walk.answer.proved.add(continuationEvidenceDigest(record));
  return true;
}

function requiredReads(walk: Walk, nodes: readonly RuntimeFlowNode[], target: number) {
  if (!walk.answer.absent || walk.answer.continuation || !behindSettledWork(nodes, target)) return undefined;
  return readsForNextSave(nodes, target, id => walk.omissions.asserted.has(id));
}

function expired(walk: Walk, node: Task, record: RunCheckpointRecord, at: string) {
  const { run, descriptor, omissions, answer } = walk;
  const { workflow, runId, startAt, attempt, freshnessOverride } = run.envelope;
  const nodes = descriptorRuntimeNodes(descriptor);
  const scheduled = nodes.filter(item => item.kind === "transaction" && !omissions.omitted.has(item.id)
    && !omissions.manual.has(item.id) && !omissions.asserted.has(item.id)
    && !answer.continuation?.checkpoints.some(row => row.nodeId === item.id) && !walk.retained.has(item.id)).map(item => item.id);
  const read = { nodeId: node.id, taskId: node.uses.id, freshness: node.uses.freshness, provenance: record.provenance };
  return auditCheckpointFreshness({ workflowId: workflow, runId, startAt: startAt ?? node.id, attempt, nodes, scheduled,
    replayed: [read], now: new Date(at), ...(freshnessOverride ? { overrides: freshnessOverride } : {}) }).length > 0;
}

function repeatRead(walk: Walk, node: Task, needed: Needed, entered: boolean) {
  const { absent, continuation, validating, running } = walk.answer;
  if (!absent) return false;
  if (!continuation && !needed) return node.replay === "always-rerun";
  if (needed && (!needed.has(node.id) || !walk.retained.has(node.id))) return false;
  if (continuation && node.replay !== "always-rerun") return false;
  if (needed && refreshDependency(node, false, walk.fresh)) return true;
  const record = selectedRecord(walk, node);
  const bound = entered ? running : validating;
  return record !== undefined && bound !== undefined && expired(walk, node, record, bound);
}

function taskTransition(walk: Walk, node: Task, needed: Needed, observed: string[]) {
  if (walk.omissions.asserted.has(node.id)) {
    if (node.when?.of.from === "input" && !evaluateNodeCondition(node.when, taskScope(walk, node))) return conditionSkip(walk, node);
    return observed.shift() === node.id && provedAssertion(walk, node) && replay(walk, node) && finishedControl(walk, node, "operator-asserted");
  }
  if (!repeatRead(walk, node, needed, observed[0] === node.id)) {
    if (node.when && !evaluateNodeCondition(node.when, taskScope(walk, node))) return conditionSkip(walk, node);
    return replay(walk, node);
  }
  return observed.shift() === node.id && freshTask(walk, node, observed);
}

function applies(walk: Walk, node: RuntimeFlowNode, skipped: Set<string>) {
  if (skipped.has(node.id) || node.dependsOn.some(id => skipped.has(id))) {
    skipped.add(node.id);
    return false;
  }
  return !walk.omissions.manual.has(node.id) && !walk.omissions.omitted.has(node.id) && !unboundLookup(walk, node);
}

function orderedEvents(walk: Walk, ancestors: readonly RuntimeFlowNode[]) {
  let index = -1;
  for (const [id, event] of walk.events) {
    const position = ancestors.findIndex(node => node.id === id);
    if (position <= index || Date.parse(event.occurredAt) < Date.parse(walk.answer.requestedAt)
      || Date.parse(event.recordedAt) > Date.parse(walk.answer.released)) return false;
    index = position;
  }
  return true;
}

function interruptedEntry(walk: Walk, node: RuntimeFlowNode, needed: Needed) {
  const { release } = walk.answer, asserted = walk.omissions.asserted.has(node.id);
  if (release !== "interrupted" && (release !== "stopped" || asserted || node.kind !== "task")) return false;
  if (node.kind !== "task" && node.kind !== "parallel" && node.kind !== "branch") return false;
  if (!uncreditedEntry(walk, node, walk.entered, asserted)) return false;
  if (node.kind === "parallel") return true;
  if (node.kind === "branch") return node.dependsOn.every(id => walk.outputs.has(id) || walk.conditions.has(id));
  return interruptedTask(walk, node, needed, asserted);
}

function interruptedTask(walk: Walk, node: Task, needed: Needed, asserted: boolean) {
  if (asserted) {
    if (node.when?.of.from === "input" && !evaluateNodeCondition(node.when, taskScope(walk, node))) return false;
    return provedAssertion(walk, node) && (!walk.events.has(node.id)
      || retainedValue(walk, node, taskScope(walk, node), walk.omissions.asserted.get(node.id)?.step) !== undefined);
  }
  if (!repeatRead(walk, node, needed, true)) return false;
  if (node.when && !evaluateNodeCondition(node.when, taskScope(walk, node))) return walk.answer.release === "interrupted" && conditionSkip(walk, node, false);
  return selectedRecord(walk, node) !== undefined;
}

function omittedNode(walk: Walk, node: RuntimeFlowNode) {
  if (walk.omissions.stopped.has(node.id) || walk.retained.has(node.id)) return false;
  if (node.kind === "gate" && readContinuationGate(walk.repositories, walk.run.envelope, node.id)) return false;
  return finishedControl(walk, node, "step-omitted");
}

function advanceTime(walk: Walk, at: number) {
  if (!(at >= walk.lastEvidence && at <= Date.parse(walk.answer.released))) return false;
  walk.lastEvidence = at;
  return true;
}

function advanceEvent(walk: Walk, node: RuntimeFlowNode, remaining: number) {
  const entry = walk.entries[walk.entries.length - remaining], event = walk.events.get(node.id), ordered = walk.run.envelope.stepOmissions?.length;
  if (ordered && entry?.id === node.id && (node.kind === "child-run" || walk.omissions.asserted.has(node.id)) && !advanceTime(walk, Date.parse(entry.at))) return false;
  if (!event) return true;
  if (node.kind !== "task" && node.kind !== "transaction") return false;
  walk.pending--;
  return !ordered || event.payload.kind !== "checkpoint-replayed" || event.occurredAt === event.recordedAt && advanceTime(walk, Date.parse(event.occurredAt));
}

function advancePrefixNode(walk: Walk, node: RuntimeFlowNode, remaining: string[], plan: { needed: Needed; skipped: Set<string> }) {
  const { needed, skipped } = plan;
  if (!applies(walk, node, skipped)) {
    if (walk.events.has(node.id)) return "invalid";
    if (!skipped.has(node.id) && (walk.omissions.manual.has(node.id) || walk.omissions.omitted.has(node.id)) && !omittedNode(walk, node)) return "invalid";
    return "skipped";
  }
  if (!advanceEvent(walk, node, remaining.length)) return "invalid";
  if (!walk.pending && remaining.length === 1 && remaining[0] === node.id && interruptedEntry(walk, node, needed)) return "interrupted";
  return matchesNode(walk, node, remaining, plan) ? "matched" : "invalid";
}

function omissionSource(walk: Walk, step: string) {
  const spec = walk.descriptor.stepOmissions.find(item => item.step === step);
  return spec && Object.keys(spec.produces).every(id => {
    const producer = descriptorRuntimeNodes(walk.descriptor).find(node => node.id === id);
    return producer?.kind === "task" && walk.omissions.asserted.get(id)?.step === step && assertionRecord(walk, producer, step) !== undefined;
  });
}

function trailingPair(walk: Walk, node: RuntimeFlowNode) {
  const step = walk.omissions.manual.get(node.id) ?? walk.omissions.omitted.get(node.id);
  if (step) return omissionSource(walk, step) && omittedNode(walk, node);
  if (!walk.answer.continuation || !walk.run.envelope.stepOmissions?.length || node.kind !== "task" && (node.kind !== "gate" || node.resolvedBy !== "operator")) return false;
  if (!node.when || evaluateNodeCondition(node.when, taskScope(walk, node))) return false;
  if (node.kind === "gate" && readContinuationGate(walk.repositories, walk.run.envelope, node.id)) return false;
  return conditionSkip(walk, node);
}

function trailingOmissions(walk: Walk, nodes: readonly RuntimeFlowNode[], lastEntry: string | undefined) {
  const settled = lastEntry === undefined || walk.events.has(lastEntry) || descriptorRuntimeNodes(walk.descriptor).some(node => node.id === lastEntry && node.kind === "child-run");
  const boundary = (next?: RuntimeFlowNode) => next && (walk.omissions.manual.has(next.id) || walk.omissions.omitted.has(next.id)
    || lastEntry !== undefined && walk.fresh.has(lastEntry) && walk.run.envelope.stepOmissions?.length && next.kind === "task" && !next.when && next.replay === "always-rerun");
  if (!settled) return !walk.executions.size;
  if (!walk.executions.size) return !boundary(nodes[0]) || noLaterStep(walk, walk.lastEvidence);
  if (!omissionRelease(walk) || walk.entered && Date.parse(walk.entered) > walk.lastEvidence) return false;
  for (const node of nodes) {
    if (!trailingPair(walk, node)) return false;
    if (!walk.executions.size) return noLaterStep(walk, walk.lastEvidence);
  }
  return false;
}

function checkPrefix(walk: Walk, observed: readonly string[]) {
  const nodes = descriptorRuntimeNodes(walk.descriptor), target = nodes.findIndex(node => node.id === walk.run.envelope.startAt && node.kind === "transaction");
  if (target < 0) return false;
  const skipped = new Set<string>(), ancestors = nodes.slice(0, target), needed = requiredReads(walk, nodes, target), remaining = [...observed];
  if (!orderedEvents(walk, ancestors)) return false;
  for (const [index, node] of ancestors.entries()) {
    if (!remaining.length && !walk.pending) return trailingOmissions(walk, ancestors.slice(index), observed.at(-1)) && matchesTarget(walk, nodes[target], skipped, remaining);
    const advance = advancePrefixNode(walk, node, remaining, { needed, skipped });
    if (advance === "invalid") return false;
    if (advance === "interrupted") return true;
  }
  return matchesTarget(walk, nodes[target], skipped, remaining);
}

function matchesNode(walk: Walk, node: RuntimeFlowNode, remaining: string[], plan: { needed: Needed; skipped: Set<string> }) {
  if (node.kind === "task") return taskTransition(walk, node, plan.needed, remaining);
  if (node.kind === "transaction") {
    if (walk.answer.absent && walk.answer.continuation) {
      if (remaining.shift() !== node.id) return false;
      transactionSteps(walk.executions, walk.run, node.id);
    }
    return replay(walk, node);
  }
  if (node.kind === "gate") return retainedGate(walk, node);
  const expected = prerequisite(walk, node, plan.skipped);
  return expected !== undefined && remaining.shift() === expected;
}

function matchesTarget(walk: Walk, write: RuntimeFlowNode | undefined, skipped: Set<string>, remaining: string[]) {
  if (!write || !applies(walk, write, skipped)) return false;
  if (!remaining.length) return true;
  if (remaining.length !== 1 || remaining[0] !== write.id) return false;
  transactionSteps(walk.executions, walk.run, write.id);
  return write.dependsOn.every(id => {
    const node = descriptorRuntimeNodes(walk.descriptor).find(candidate => candidate.id === id);
    if (!node) return false;
    return node.kind === "parallel" || node.kind === "child-run" || walk.outputs.has(id) || walk.conditions.has(id);
  });
}

function listedRecords(repositories: AuthorityRepositories, run: RunRecord, generation: number, events: Walk["events"]) {
  const { workflow, itemId, runId, attempt } = run.envelope;
  const records = repositories.runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt).filter(row => row.claimGeneration === generation);
  if (records.length !== [...events.values()].filter(event => event.payload.kind === "checkpoint-recorded").length) return false;
  return records.every(row => {
    const event = events.get(row.nodeId)?.payload;
    const stored = repositories.runCheckpoints.get(row);
    return event?.kind === "checkpoint-recorded" && canonicalJsonStringify(event.checkpoint) === canonicalJsonStringify(timelineCheckpointReference(row))
      && stored !== undefined && canonicalJsonStringify(stored) === canonicalJsonStringify(row);
  });
}

function planningWindow(answer: CheckClaim): answer is CheckClaim & { running: string } {
  return !!answer.validating && !!answer.running && Date.parse(answer.validating) <= Date.parse(answer.running) && Date.parse(answer.running) <= Date.parse(answer.released);
}

function onlyParkedTransaction(run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined, nodes: readonly string[], executions: Set<string>) {
  const first = descriptor && descriptorRuntimeNodes(descriptor)[0];
  if (descriptor?.id !== run.envelope.workflow || first?.kind !== "transaction" || first.id !== run.envelope.startAt || nodes.length !== 1 || nodes[0] !== first.id) return false;
  transactionSteps(executions, run, first.id);
  return !executions.size;
}

const emptyPrefix = (nodes: readonly string[], events: Walk["events"], executions: Set<string>) => !nodes.length && !events.size && !executions.size;
function matchesDescriptor(run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined): descriptor is AnyWorkflowDescriptor {
  return descriptor !== undefined && descriptor.id === run.envelope.workflow && descriptor.version === run.envelope.descriptorVersion
    && descriptor.contractFingerprint === run.envelope.contractFingerprint;
}

export function provedCheckPrefix(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined, prefix: Prefix) {
  const { generation, entries, answer, parked } = prefix, history = checkHistory({ repositories, run, generation, answer });
  const nodes = entries.map(entry => entry.id), entered = entries.at(-1)?.at;
  if (!history || !listedRecords(repositories, run, generation, history.events)) return false;
  const node = matchesDescriptor(run, descriptor) ? descriptorRuntimeNodes(descriptor).find(candidate => candidate.id === nodes.at(-1)) : undefined;
  const executions = claimExecutions(repositories, run, generation, { node, answer, entered, events: history.events });
  if (!executions) return false;
  if (emptyPrefix(nodes, history.events, executions)) return true;
  if (!planningWindow(answer)) return false;
  if (!matchesDescriptor(run, descriptor)) return parked && !history.events.size && onlyParkedTransaction(run, descriptor, nodes, executions);
  const omissions = planStepOmissions(stepOmissionGraphView(descriptor), run.envelope.stepOmissions ?? []);
  if (omissions.refusals.length) return false;
  return checkPrefix({ repositories, run, descriptor, generation, omissions, executions, answer, entries, entered, ...history, pending: history.events.size,
    outputs: new Map(), conditions: new Set(), fresh: new Set(), lastStep: 0, lastEvidence: Date.parse(answer.running) }, nodes) && !executions.size;
}
