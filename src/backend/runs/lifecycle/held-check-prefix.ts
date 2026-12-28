import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { timelineCheckpointReference, type TimelineEventRecord } from "../../../models/events/timeline.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import { REFERENCE_CHECK_ID, REFERENCE_LOOKUP_NODE } from "../../../models/processing/workbooks/reference-fields.js";
import { loadCheckpoint, checkpointLookupKey, checkpointRecordKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { evaluateNodeCondition } from "../../../models/workflow/node-condition.js";
import { planStepOmissions, type StepOmissionPlan } from "../../../models/workflow/step-omission.js";
import { stepOmissionGraphView } from "../start/step-selection.js";
import { jsonLeafPaths } from "../provenance/task-provenance.js";
import { deriveStableUuid, lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { originalCheckpoint, readContinuationGate, matchesGateSettlement } from "../../storage/sqlite/run-continuation.js";
import { AuthenticatedRunContinuation } from "../../storage/sqlite/run-continuation-delegation.js";

export type CheckAnswer = { absent: boolean; fencedAt: string; requestedAt: string };
type Task = Extract<RuntimeFlowNode, { kind: "task" }>;
type Walk = { answer: CheckAnswer & { continued: boolean }; events: Map<string, TimelineEventRecord>;
  pending: number; omissions: StepOmissionPlan; fresh: Map<string, JsonValue>; lastStep: number;
  repositories: AuthorityRepositories; run: RunRecord; generation: number; descriptor: AnyWorkflowDescriptor };
type Branch = Extract<RuntimeFlowNode, { kind: "branch" }>;

function claimEvents(repositories: AuthorityRepositories, run: RunRecord, generation: number) {
  const { runId, attempt, workflow } = run.envelope;
  const events = new Map<string, TimelineEventRecord>();
  for (let after = 0; ;) {
    const page = repositories.timelineEvents.page({ runId, after, limit: 1000 });
    for (const event of page) {
      const { payload } = event;
      if (payload.kind !== "checkpoint-recorded" && payload.kind !== "checkpoint-replayed" || payload.claimGeneration !== generation) continue;
      const id = payload.checkpoint.nodeId;
      if (events.has(id) || payload.runId !== runId || payload.workflow !== workflow || payload.attempt !== attempt) return undefined;
      events.set(id, event);
    }
    const last = page.at(-1);
    if (!last || page.length < 1000) return events;
    after = last.cursor;
  }
}

function replayedValue({ repositories, run, generation, fresh, omissions, events }: Walk, nodeId: string) {
  if (fresh.has(nodeId)) return fresh.get(nodeId);
  const { runId } = run.envelope;
  const eventId = lifecycleCommandId("timeline-checkpoint-replayed", { runId, nodeId, claimGeneration: generation });
  const event = repositories.timelineEvents.get(eventId);
  const payload = event?.payload;
  const listed = events.get(nodeId);
  if (!listed || listed.eventId !== eventId || event?.source.kind !== "native" || payload?.kind !== "checkpoint-replayed"
    || canonicalJsonStringify(event) !== canonicalJsonStringify(listed)) return undefined;
  const record = originalCheckpoint(repositories, run, nodeId, generation - 1);
  if (!record || record.assertion?.step !== omissions.asserted.get(nodeId)?.step
    || canonicalJsonStringify(timelineCheckpointReference(record)) !== canonicalJsonStringify(payload.checkpoint)) return undefined;
  return record.output.value;
}

function stepFacts(walk: Walk, node: RuntimeFlowNode) {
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
  if (facts.some(row => row.runId !== runId || row.cursor <= start.cursor || next && row.cursor >= next.cursor
    || !("execution" in row.fact) || row.fact.attempt !== attempt || row.fact.execution !== execution)) return undefined;
  return facts;
}

function finishedControl(walk: Walk, node: RuntimeFlowNode, reason?: "operator-asserted" | "condition-false" | "cancelled") {
  const facts = stepFacts(walk, node);
  if (!facts) return false;
  const end = facts[1]?.fact;
  const skipped = reason === "cancelled" ? undefined : reason;
  if (facts.length !== 2 || !facts[0] || !facts[1] || facts[0].cursor <= walk.lastStep || facts[1].cursor <= facts[0].cursor || facts[0].fact.kind !== "step-started"
    || end?.kind !== "step-finished" || end.outcome !== (skipped ? "skipped" : reason ?? "done") || end.notRunReason !== (skipped ?? null)) return false;
  walk.lastStep = facts[1].cursor;
  return true;
}

function branchPath(walk: Walk, node: Branch, skipped: Set<string>) {
  const { run } = walk;
  if (!finishedControl(walk, node)) return false;
  const outputs: Record<string, JsonValue> = {};
  for (const id of node.dependsOn) {
    const value = replayedValue(walk, id);
    if (value === undefined) return false;
    outputs[id] = value;
  }
  const selected = node.choose({ input: run.input.parsed.value, outputs, references: runWorkbookReferenceTypeIds(run.input.workbookReferences) });
  if (!Object.hasOwn(node.cases, selected)) return false;
  for (const [key, targets] of Object.entries(node.cases)) {
    if (key !== selected) targets.forEach(id => skipped.add(id));
  }
  return true;
}

function retainedChild({ repositories, run }: Walk, node: Extract<RuntimeFlowNode, { kind: "child-run" }>) {
  if (node.await !== "terminal") return false;
  const { runId, traceId, attempt } = run.envelope;
  const evidence = AuthenticatedRunContinuation.authenticate(repositories, run.envelope).dependency(node.id, node.edgeId);
  if (!evidence || evidence.parentRunId !== runId || evidence.manifest.join !== node.join || evidence.manifest.cardinality !== node.cardinality
    || canonicalJsonStringify(evidence.manifest.policy) !== canonicalJsonStringify(node.policy)
    || evidence.children.some(child => child.run.envelope.workflow !== node.target.id || child.run.envelope.dryRun)) return false;
  const execution = `${traceId}/${node.id}#join-${evidence.manifest.manifestId}`;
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
  const nodes = descriptorRuntimeNodes(walk.descriptor);
  return nodes.find(candidate => candidate.kind === "parallel" && candidate.branches.some(branch => branch.nodes.includes(node.id)))?.id ?? node.id;
}

function retainedTarget(walk: Walk, write: RuntimeFlowNode) {
  const { run, repositories, descriptor } = walk;
  return write.dependsOn.every(id => {
    const node = descriptorRuntimeNodes(descriptor).find(candidate => candidate.id === id);
    if (node?.kind === "task") return replayedValue(walk, id) !== undefined;
    if (node?.kind !== "gate") return node !== undefined;
    const gate = readContinuationGate(repositories, run.envelope, id);
    return gate !== undefined && matchesGateSettlement(repositories, run, gate);
  });
}

function taskScope(walk: Walk, node: Task) {
  const { run } = walk;
  const outputs: Record<string, JsonValue> = {};
  for (const id of node.dependsOn) {
    const value = replayedValue(walk, id);
    if (value !== undefined) outputs[id] = value;
  }
  const asserted = node.dependsOn.filter(id => outputs[id] !== undefined && walk.omissions.asserted.has(id));
  return { input: run.input.parsed.value, outputs, references: runWorkbookReferenceTypeIds(run.input.workbookReferences),
    protectedInputBindings: retainedRunProtectedBindings(run), ...(asserted.length ? { asserted } : {}) };
}

function recordedTask(walk: Walk, node: Task, record: RunCheckpointRecord) {
  const { repositories, run } = walk;
  const { runId, workflow, itemId, attempt, descriptorVersion, contractFingerprint } = run.envelope;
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

function assertionRecord(walk: Walk, node: Task) {
  const { repositories, run, generation, answer } = walk;
  const { workflow, itemId, attempt, runId } = run.envelope;
  const rows = repositories.runCheckpoints.listByAttempt(workflow, itemId, node.id, attempt)
    .filter(record => record.runId === runId && record.claimGeneration <= generation);
  const original = rows[0];
  if (rows.length !== 1 || !original || original.claimGeneration >= generation || !recordedTask(walk, node, original)
    || Date.parse(original.writtenAt) > Date.parse(answer.fencedAt) || replayedValue(walk, node.id) === undefined) return undefined;
  return finishedControl({ ...walk, generation: original.claimGeneration, lastStep: 0 }, node, "operator-asserted") ? original : undefined;
}

function assertedTask(walk: Walk, node: Task) {
  const assertion = walk.omissions.asserted.get(node.id);
  const original = assertionRecord(walk, node);
  if (!assertion || !original?.assertion || original.assertion.step !== assertion.step) return false;
  const { assertedAt } = original.assertion;
  if (Date.parse(assertedAt) > Date.parse(original.writtenAt)) return false;
  const expected = assertion.produce({ facts: assertion.facts, assertedAt, scope: taskScope(walk, node) });
  const parsed = node.uses.output.safeParse(expected);
  const provenance = jsonLeafPaths(original.output.value).map(path => ({ path, source: "operator", observedAt: assertedAt, originalObservedAt: assertedAt }));
  return parsed.success && canonicalJsonStringify(parsed.data) === canonicalJsonStringify(original.output.value)
    && canonicalJsonStringify(provenance) === canonicalJsonStringify(original.provenance)
    && finishedControl(walk, node, "operator-asserted");
}

function freshOrigins({ run, generation }: Walk, node: Task, record: RunCheckpointRecord) {
  const { runId, attempt, traceId } = run.envelope;
  const execution = taskSpanPath(traceId, node.id, 1, generation);
  return record.observationOrigins?.every(({ origin }) => origin.nodeId === node.id
    ? origin.runId === runId && origin.attempt === attempt && origin.taskId === node.uses.id && origin.spanPath === execution
    : node.dependsOn.includes(origin.nodeId));
}

function cancelledRead(walk: Walk, node: Task) {
  const { repositories, run, generation, events, fresh } = walk;
  const { runId, workflow, itemId, attempt } = run.envelope;
  const key = { runId, nodeId: node.id, claimGeneration: generation };
  const checkpoint = { ...key, workflowId: workflow, itemId, attempt };
  if (repositories.timelineEvents.get(deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(checkpoint)))) return false;
  if (events.has(node.id) || repositories.timelineEvents.get(lifecycleCommandId("timeline-checkpoint-replayed", key))
    || repositories.runCheckpoints.get(checkpoint)
    || !finishedControl(walk, node, "cancelled")) return false;
  const rows = repositories.runStateFacts.list(runId);
  const next = rows.filter(row => row.fact.kind === "claimed")[generation];
  if (rows.some(row => row.cursor > walk.lastStep && (!next || row.cursor < next.cursor))) return false;
  return repositories.runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt)
    .every(record => record.claimGeneration !== generation || fresh.has(record.nodeId));
}

function freshTask(walk: Walk, node: Task, observed: string[]) {
  const { run, generation, repositories, answer } = walk;
  const { runId, workflow, itemId, attempt } = run.envelope;
  const rows = repositories.runCheckpoints.listByAttempt(workflow, itemId, node.id, attempt)
    .filter(record => record.runId === runId && record.claimGeneration === generation);
  if (node.when && !evaluateNodeCondition(node.when, taskScope(walk, node))) {
    return !rows.length && !walk.events.has(node.id) && finishedControl(walk, node, "condition-false");
  }
  const record = rows[0];
  if (observed.shift() !== node.id) return false;
  if (!rows.length) return !observed.length && !walk.pending && cancelledRead(walk, node);
  if (rows.length !== 1 || !record || record.assertion || !freshOrigins(walk, node, record)
    || Date.parse(record.writtenAt) < Date.parse(answer.requestedAt) || !recordedTask(walk, node, record) || !finishedControl(walk, node)) return false;
  walk.fresh.set(node.id, record.output.value);
  return true;
}

function requiredReads(walk: Walk, nodes: readonly RuntimeFlowNode[], target: number) {
  const before = nodes.slice(0, target);
  if (!walk.answer.absent || walk.answer.continued) return new Set<string>();
  const retained = before.some(node => node.kind === "child-run" || node.kind === "branch" || node.kind === "transaction");
  const needed = new Set<string>(nodes.slice(target).flatMap(node => node.dependsOn));
  for (const node of before.toReversed()) {
    if (!retained) needed.add(node.id);
    if (needed.has(node.id) && node.kind !== "transaction" && node.kind !== "child-run" && !walk.omissions.asserted.has(node.id)) {
      node.dependsOn.forEach(id => needed.add(id));
    }
  }
  return needed;
}

function taskTransition(walk: Walk, node: Task, needed: Set<string>, observed: string[]) {
  if (walk.omissions.asserted.has(node.id)) {
    if (node.when?.of.from === "input" && !evaluateNodeCondition(node.when, taskScope(walk, node))) return true;
    return observed.shift() === node.id && assertedTask(walk, node);
  }
  if (!needed.has(node.id) || node.replay !== "always-rerun" && !node.dependsOn.some(id => walk.fresh.has(id))) {
    return !walk.events.has(node.id) || replayedValue(walk, node.id) !== undefined;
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
    if (position <= index || Date.parse(event.occurredAt) < Date.parse(walk.answer.requestedAt)) return false;
    index = position;
  }
  return true;
}

function checkPrefix(walk: Walk, observed: readonly string[]) {
  const { descriptor, run } = walk;
  const nodes = descriptorRuntimeNodes(descriptor);
  const target = nodes.findIndex(node => node.id === run.envelope.startAt && node.kind === "transaction");
  if (target < 0) return false;
  const skipped = new Set<string>();
  if (!orderedEvents(walk, nodes.slice(0, target))) return false;
  const needed = requiredReads(walk, nodes, target);
  const remaining = [...observed];
  for (const node of nodes.slice(0, target)) {
    if (!applies(walk, node, skipped)) {
      if (walk.events.has(node.id)) return false;
      continue;
    }
    if (walk.events.has(node.id)) walk.pending--;
    if (!matchesNode(walk, node, remaining, { needed, skipped })) return false;
    if (!remaining.length && !walk.pending) break;
  }
  return matchesTarget(walk, nodes[target], skipped, remaining);
}

function matchesNode(walk: Walk, node: RuntimeFlowNode, remaining: string[], plan: { needed: Set<string>; skipped: Set<string> }) {
  if (node.kind === "task") return taskTransition(walk, node, plan.needed, remaining);
  if (node.kind === "transaction" || node.kind === "gate") return true;
  const expected = prerequisite(walk, node, plan.skipped);
  return expected !== undefined && remaining.shift() === expected;
}

function matchesTarget(walk: Walk, write: RuntimeFlowNode | undefined, skipped: Set<string>, remaining: string[]) {
  if (!write || !applies(walk, write, skipped)) return false;
  return !remaining.length || remaining.length === 1 && remaining[0] === write.id && retainedTarget(walk, write);
}

export function provedCheckPrefix(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined,
  { generation, nodes, answer }: { answer: Walk["answer"]; generation: number; nodes: readonly string[] }) {
  if (!nodes.length) return true;
  if (!descriptor || descriptor.id !== run.envelope.workflow || descriptor.version !== run.envelope.descriptorVersion
    || descriptor.contractFingerprint !== run.envelope.contractFingerprint) return false;
  const omissions = planStepOmissions(stepOmissionGraphView(descriptor), run.envelope.stepOmissions ?? []);
  const events = claimEvents(repositories, run, generation);
  if (!events || omissions.refusals.length) return false;
  return checkPrefix({ repositories, run, descriptor, generation, omissions, answer, events, pending: events.size, fresh: new Map(), lastStep: 0 }, nodes);
}
