import { AuthenticatedRunContinuation } from "../../storage/sqlite/run-continuation-delegation.js";
import { originalCheckpoint, RunContinuationRefusedError, readContinuationGate, validateRunContinuation } from "../../storage/sqlite/run-continuation.js";
import { timelineCheckpointReference } from "../../../models/events/timeline.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { JsonValueSchema, canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { GateResultRecord } from "../../../models/workflow/gates.js";
import type { NodeId } from "../../../rules/identity/ids.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { TerminalDependencyEvidence } from "../../../models/run/result.js";
import { referenceComparisonForGate } from "../../../models/processing/workbooks/reference-fields.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { checkpointRecordKey, CheckpointExpectationSchema, type CheckpointPatch, type ReplayedCheckpoint, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { projectTransactionOutcome, type RuntimeFlowNode, type RuntimeScope } from "../../../models/workflow/graph.js";
import { evaluateNodeCondition } from "../../../models/workflow/node-condition.js";
import { orderOnlyOmission } from "../../../models/workflow/step-omission.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import { delegationEvidenceOutput, resolveDelegationEvidenceOutput } from "../../../models/run/result.js";
import { deriveStableUuid, lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import type { ChildRunRuntimeNode, RunExecutionContext, RunExecutionState, TaskRuntimeNode } from "./run-execution-contract.js";
import { requestedParkedWriteRecheck } from "./run-execution-write.js";

type PlanEntry =
  | Readonly<{ mode: "execute" }>
  | Readonly<{ mode: "replay"; record: RunCheckpointRecord; deferred?: true; patches?: readonly CheckpointPatch[] }>
  | Readonly<{ mode: "skipped-condition" }>
  | Readonly<{ mode: "skipped-branch" }>

  | Readonly<{ mode: "asserted"; replay?: RunCheckpointRecord }>

  | Readonly<{ mode: "omitted" }>
  | Readonly<{ mode: "manual" }>
  | Readonly<{ mode: "replay-child"; evidence: Extract<TerminalDependencyEvidence, { state: "delegation-resolved" }> }>
  | Readonly<{ mode: "replay-gate"; record: GateResultRecord }>;
function inactive(node: RuntimeFlowNode | undefined, read: (ids: readonly NodeId[]) => RuntimeScope) {
  return (node?.kind === "task" || node?.kind === "gate" && node.resolvedBy === "operator")
    && node.when !== undefined && !evaluateNodeCondition(node.when, read(node.dependsOn));
}

function childValue(context: RunExecutionContext, source: RunRecord, dependency: NodeId, dependencyNode: RuntimeFlowNode | undefined) {
  const { deps } = context;
  if (dependencyNode?.kind === "child-run") {
    const child = deps.authority.withAuthorityTransaction?.(repositories => AuthenticatedRunContinuation.authenticate(repositories, source.envelope)
      .dependency(String(dependency), String(dependencyNode.edgeId), true));
    if (child !== undefined) return JsonValueSchema.parse(delegationEvidenceOutput(child, dependencyNode.target.result, deps.authority.runLifecycle?.evidenceSchemaHash));
  }
  throw new RunContinuationRefusedError("run-continuation-input-context-unavailable");
}

function sourceValue(deps: RunExecutionContext["deps"], dependencyNode: RuntimeFlowNode | undefined, checkpoint: RunCheckpointRecord) {
  return dependencyNode?.kind === "transaction"
    ? JsonValueSchema.parse(projectTransactionOutcome(dependencyNode.commit.uses, checkpoint.output.value, "Continuation source scope",
      { checkpoint, schemaReader: deps.authority.runLifecycle?.evidenceSchemaHash })) : checkpoint.output.value;
}

function reviewDependency(context: RunExecutionContext, source: RunRecord, dependency: NodeId, record: RunCheckpointRecord) {
  const event = context.deps.authority.authority.timelineEvents.get(deriveStableUuid("timeline-checkpoint-recorded", checkpointRecordKey(record)));
  const envelope = source.envelope;
  const owned = record.runId === envelope.runId ? record.attempt === envelope.attempt
    : envelope.continuation?.checkpoints.some(row => row.runId === record.runId && row.nodeId === dependency);
  if (!owned || record.itemId !== envelope.itemId || record.nodeId !== dependency || record.workflowId !== source.envelope.workflow || event?.source.kind !== "native"
    || event.payload.kind !== "checkpoint-recorded" || event.payload.runId !== record.runId
    || event.payload.attempt !== record.attempt || event.payload.claimGeneration !== record.claimGeneration
    || canonicalJsonStringify(event.payload.checkpoint) !== canonicalJsonStringify(timelineCheckpointReference(record))) {
    throw new RunContinuationRefusedError("run-reference-review-dependency-mismatch");
  }
}

function assertDependencyKind(node: RuntimeFlowNode | undefined, checkpoint?: RunCheckpointRecord, gate?: GateResultRecord) {
  if (checkpoint !== undefined && node?.kind !== "task" && node?.kind !== "transaction"
    || gate !== undefined && node?.kind !== "gate") {
    throw new RunContinuationRefusedError("run-reference-review-dependency-substitution");
  }
}

function retainedBranch(node: Extract<RuntimeFlowNode, { kind: "branch" }>, scope: RuntimeScope, reader?: NodeId) {
  const selected = node.choose(scope);
  if (!Object.hasOwn(node.cases, selected) || Object.entries(node.cases).some(([key, targets]) =>
    key !== selected && reader !== undefined && targets.includes(reader))) {
    throw new RunContinuationRefusedError("run-gate-resume-branch-unavailable");
  }
  return { selected };
}

function sourceReader(context: RunExecutionContext, continuationSources: ReturnType<typeof validateRunContinuation>, review: boolean) {
  const { deps, descriptor, runId, nodes, getRun } = context;
  const sourceScopeFor = (sourceRunId: string, dependsOn: readonly NodeId[], pick: (source: RunRecord,
    dependency: NodeId) => RunCheckpointRecord | undefined, { conditions = true, reader }: { conditions?: boolean; reader?: NodeId } = {}): RuntimeScope => {
    const source = sourceRunId === runId ? getRun() : continuationSources.find(row => row.envelope.runId === sourceRunId);
    if (source === undefined) throw new RunContinuationRefusedError("run-continuation-input-source-unavailable");
    const values: Record<string, JsonValue> = {};
    const asserted: string[] = [];
    const readDependency = (dependency: NodeId, dependencyNode: RuntimeFlowNode | undefined) => {
      const checkpoint = pick(source, dependency);
      const gate = readContinuationGate(deps.authority.authority, source.envelope, String(dependency));
      if (review) assertDependencyKind(dependencyNode, checkpoint, gate);
      if (review && dependencyNode?.kind === "branch") {
        const scope = sourceScopeFor(sourceRunId, dependencyNode.dependsOn, pick, { reader: dependencyNode.id });
        values[dependency] = retainedBranch(dependencyNode, scope, reader);
      }
      else if (checkpoint !== undefined) {
        if (review) reviewDependency(context, source, dependency, checkpoint);
        if (checkpoint.assertion !== undefined) asserted.push(String(dependency));
        values[String(dependency)] = sourceValue(deps, dependencyNode, checkpoint);
      }
      else if (gate !== undefined) values[String(dependency)] = gate.result.value;
      else if (reader !== undefined && orderOnlyOmission(descriptor.stepOmissions, source.envelope.stepOmissions, String(reader), String(dependency))) return;
      else {
        values[String(dependency)] = childValue(context, source, dependency, dependencyNode);
      }
    };
    for (const dependency of dependsOn) {
      const node = nodes.find(candidate => candidate.id === dependency);
      if (conditions && inactive(node, ids => sourceScopeFor(sourceRunId, ids, pick))) continue;
      readDependency(dependency, node);
    }
    return { input: source.input.parsed.value, outputs: values, references: runWorkbookReferenceTypeIds(source.input.workbookReferences),
      ...(asserted.length === 0 ? {} : { asserted }),
      protectedInputBindings: retainedRunProtectedBindings(source) };
  };
  return sourceScopeFor;
}

function recheckInputs(context: RunExecutionContext, startIndex: number | undefined, startNode: RuntimeFlowNode | undefined) {
  const { deps, initial, claim, descriptor, envelope, runId, nodes } = context;
  const startsAtPayPath = startNode?.kind === "transaction" && startNode.commit.uses.id === "ucpath/submit-paypath-work-study";
  return !startsAtPayPath ? undefined : deps.authority.withAuthorityTransaction?.(repositories => {
    const request = requestedParkedWriteRecheck(repositories, initial, startNode);
    if (request?.command.type !== "recheck-write") return undefined;
    const { intent } = request;
    const ancestors = new Set(nodes.slice(0, startIndex).filter(node => node.kind === "task").map(node => node.id));
    const checkpoints = new Map<string, RunCheckpointRecord>();
    const fencedAt = Date.parse(intent.fencedAt);
    const matches = (payload: { runId: string; workflow: string; attempt: number }, writtenAt: string, occurredAt: string) =>
      payload.runId === runId && payload.workflow === descriptor.id && payload.attempt === envelope.attempt
        && !(Date.parse(occurredAt) > fencedAt || Date.parse(writtenAt) > fencedAt);
    const parked = (payload: { writeIntentId: string; generation: number }) =>
      payload.writeIntentId === intent.writeIntentId && payload.generation === intent.generation;
    const collect = (page: ReturnType<typeof repositories.timelineEvents.page>) => {
      for (const { eventId, source, payload, occurredAt } of page) {
        if (source.kind !== "native") continue;
        if (payload.kind === "write-parked" && parked(payload)) return true;
        if (payload.kind !== "checkpoint-recorded" && payload.kind !== "checkpoint-replayed") continue;
        const reference = payload.checkpoint;
        if (!matches(payload, reference.writtenAt, occurredAt)
          || payload.claimGeneration >= claim.claimGeneration
          || !ancestors.has(reference.nodeId)) continue;
        if (payload.kind === "checkpoint-replayed" && eventId !== lifecycleCommandId("timeline-checkpoint-replayed", {
          runId, nodeId: reference.nodeId, claimGeneration: payload.claimGeneration,
        })) throw new RunContinuationRefusedError("paypath-recheck-replay-identity-mismatch");
        const record = repositories.runCheckpoints.get({ workflowId: descriptor.id, itemId: envelope.itemId,
          nodeId: reference.nodeId, attempt: reference.attempt, claimGeneration: reference.claimGeneration });
        if (record === undefined || canonicalJsonStringify(timelineCheckpointReference(record)) !== canonicalJsonStringify(reference)) {
          throw new RunContinuationRefusedError("paypath-recheck-checkpoint-unavailable");
        }
        checkpoints.set(reference.nodeId, record);
      }
      return false;
    };
    for (let after = 0; ;) {
      const page = repositories.timelineEvents.page({ runId, after, limit: 1000 });
      if (collect(page)) return checkpoints;
      const last = page.at(-1);
      if (last === undefined || page.length < 1000) return checkpoints;
      after = last.cursor;
    }
  });
}

function delegationSchemaChanged(context: RunExecutionContext, node: ChildRunRuntimeNode,
  manifest: Extract<TerminalDependencyEvidence, { state: "delegation-resolved" }>["manifest"]) {
  const { deps } = context;
  return (deps.authority.runLifecycle?.evidenceSchemaHash({ kind: "delegation-input", id: manifest.manifestId }, manifest,
    manifest.inputSchemaHash, deriveSchemaHash(node.target.input, "input")) ?? manifest.inputSchemaHash) !== deriveSchemaHash(node.target.input, "input")
      || (deps.authority.runLifecycle?.evidenceSchemaHash({ kind: "delegation-result", id: manifest.manifestId }, manifest,
        manifest.resultSchemaHash, deriveSchemaHash(node.target.result, "output")) ?? manifest.resultSchemaHash) !== deriveSchemaHash(node.target.result, "output");
}

function delegationReader(context: RunExecutionContext) {
  const { deps, envelope, runId } = context;
  const completedOwnDelegation = (node: ChildRunRuntimeNode) => {
    const evidence = deps.authority.withAuthorityTransaction?.(repositories =>
      AuthenticatedRunContinuation.authenticate(repositories, envelope).dependency(String(node.id), String(node.edgeId)));
    if (evidence === undefined || evidence.parentRunId !== runId || evidence.nodeId !== node.id || evidence.edgeId !== node.edgeId
      || node.await !== "terminal" || evidence.manifest.cardinality !== node.cardinality || evidence.manifest.join !== node.join
      || canonicalJsonStringify(evidence.manifest.policy) !== canonicalJsonStringify(node.policy)
      || delegationSchemaChanged(context, node, evidence.manifest)
      || evidence.children.some(child => child.run.envelope.workflow !== node.target.id || child.run.envelope.dryRun !== envelope.dryRun)) {
      throw new RunContinuationRefusedError("run-gate-resume-child-authority-unavailable");
    }
    resolveDelegationEvidenceOutput(evidence, node.target.result, deps.authority.runLifecycle?.evidenceSchemaHash);
    return evidence;
  };
  return completedOwnDelegation;
}

function startPosition(context: RunExecutionContext, problems: string[]) {
  const { descriptor, envelope, nodes } = context;
  const startAt = envelope.startAt;
  let startIndex: number | undefined;
  if (startAt !== undefined) {
    const found = nodes.findIndex((node) => String(node.id) === String(startAt));
    if (found < 0) {
      problems.push(`start node "${startAt}" does not exist in ${descriptor.id} v${String(descriptor.version)}`);
    } else {
      startIndex = found;
    }
  }
  return startIndex;
}

function resumeGate(context: RunExecutionContext, startNode?: RuntimeFlowNode, previousNode?: RuntimeFlowNode) {
  const { deps, envelope } = context;
  const resolvedResumeGate = envelope.continuation === undefined
    ? (startNode?.kind === "gate" ? readContinuationGate(deps.authority.authority, envelope, String(startNode.id)) : undefined)
      ?? (previousNode?.kind === "gate" ? readContinuationGate(deps.authority.authority, envelope, String(previousNode.id)) : undefined)
    : undefined;
  return resolvedResumeGate;
}

function resumePoint(context: RunExecutionContext, problems: string[]) {
  const { deps, initial, claim, envelope, runId, nodes, omissionPlan } = context;
  const startAt = envelope.startAt;
  const startIndex = startPosition(context, problems);
  const startNode = startIndex === undefined ? undefined : nodes[startIndex];
  const payPathRecheckInputs = recheckInputs(context, startIndex, startNode);
  const previousNode = startIndex === undefined ? undefined : nodes[startIndex - 1];
  const resolvedResumeGate = resumeGate(context, startNode, previousNode);
  const ownGateResume = resolvedResumeGate?.runId === runId;
  const reviewComparison = ownGateResume && resolvedResumeGate !== undefined ? referenceComparisonForGate(resolvedResumeGate.nodeId) : undefined;
  const postWriteReview = reviewComparison !== undefined && !envelope.dryRun
    && nodes.slice(0, startIndex).some(node => node.kind === "transaction")
    ? originalCheckpoint(deps.authority.authority, initial, reviewComparison, Number(claim.claimGeneration) - 1) : undefined;
  const reviewCheckpoint = (node: RuntimeFlowNode) => postWriteReview === undefined ? undefined
    : originalCheckpoint(deps.authority.authority, initial, node.id, postWriteReview.claimGeneration);
  const reviewSkippedBranches = new Set<string>();
  const retainedTransaction = (node: RuntimeFlowNode) => node.kind === "transaction"
    && (payPathRecheckInputs !== undefined && node === startNode
      || postWriteReview !== undefined && nodes.indexOf(node) < (startIndex ?? 0)
      || envelope.continuation?.checkpoints.some(row => row.nodeId === node.id) === true);
  const pendingCommits = nodes.filter(node => node.kind === "transaction" && !retainedTransaction(node)
    && !omissionPlan.omitted.has(String(node.id)) && !omissionPlan.manual.has(String(node.id)) && !omissionPlan.asserted.has(String(node.id))).map(node => node.id);
  return { startAt, startIndex, payPathRecheckInputs, resolvedResumeGate, ownGateResume, postWriteReview, reviewCheckpoint, reviewSkippedBranches, retainedTransaction, pendingCommits };
}

function publicationNodes({ nodes, envelope }: RunExecutionContext) {
  const publicationRegion = new Set<string>();
  if (envelope.dryRun) for (const node of nodes) {
    if (node.kind === "task" && node.dryRun === "stop-before-publish" || node.dependsOn.some(id => publicationRegion.has(String(id)))) publicationRegion.add(String(node.id));
  }
  return publicationRegion;
}

export function planning(context: RunExecutionContext, state: RunExecutionState, problems: string[]) {
  const { deps, claim, descriptor, envelope, runId, nodes } = context;
  const { canonicalInput } = state;
  const injectedByNode = new Map<string, CheckpointPatch[]>();
  for (const patch of envelope.injected ?? []) {
    const existing = injectedByNode.get(String(patch.nodeId));
    if (existing === undefined) injectedByNode.set(String(patch.nodeId), [patch]);
    else existing.push(patch);
  }
  const patchedInserts: RunCheckpointRecord[] = [];
  const plan = new Map<string, PlanEntry>();
  const replayedForFreshness: ReplayedCheckpoint[] = [];

  const continuationSources = validateRunContinuation(deps.authority.authority, envelope);
  const continuationAuthority = envelope.continuation === undefined ? undefined
    : deps.authority.withAuthorityTransaction?.(repositories => AuthenticatedRunContinuation.authenticate(repositories, envelope));
  if (envelope.continuation !== undefined && continuationAuthority === undefined) throw new RunContinuationRefusedError("run-continuation-authority-unavailable");
  const memberRetry = continuationAuthority === undefined ? undefined : deps.lifecycle.delegationRetryExecution({ runId, claim });
  const boundAt = (consumer: RunCheckpointRecord) => (source: RunRecord, dependency: NodeId) => originalCheckpoint(deps.authority.authority, source, String(dependency), consumer.claimGeneration);
  const reachesChild = (dependsOn: readonly NodeId[]): boolean => dependsOn.some(id => {
    const dependency = nodes.find(candidate => candidate.id === id);
    return dependency?.kind === "child-run" || (dependency?.kind === "task" || dependency?.kind === "gate" && dependency.resolvedBy === "operator")
      && dependency.when !== undefined && reachesChild(dependency.dependsOn);
  });
  const resume = resumePoint(context, problems);
  const checkpointExpectation = (node: TaskRuntimeNode) => CheckpointExpectationSchema.parse({
    descriptorVersion: descriptor.version,
    contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: taskImplFingerprint(node.uses),
    outputSchemaHash: deriveSchemaHash(node.uses.output, "output"),
  });
  const ancestorRegionOpen = canonicalInput !== undefined;
  const publicationRegion = publicationNodes(context);
  return { context, state, problems, ...resume, injectedByNode, patchedInserts, plan, replayedForFreshness,
    continuationSources, continuationAuthority, memberRetry, boundAt, sourceScopeFor: sourceReader(context, continuationSources, resume.postWriteReview !== undefined),
    reachesChild, completedOwnDelegation: delegationReader(context), checkpointExpectation, ancestorRegionOpen, publicationRegion };
}

export type Planning = ReturnType<typeof planning>;
