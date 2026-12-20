import { findGateDecision } from "../../../models/trust/gate-decisions.js";
import { authenticateWorkbookReferenceExecution } from "../../runs/workbooks.js";
import type { GateSourceRuntime } from "../gates/gate-source-runtime.js";
import { deriveGateResultCheckpointFingerprint, type GateResultRecord, type OperatorGateResultRecord, type SourceGateResultRecord } from "../../../models/workflow/gates.js";
import { authenticateStoredParkedWriteRecheck } from "../../storage/sqlite/authority-run-evidence.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { timelineCheckpointReference, type TimelineEventRecord } from "../../../models/events/timeline.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { lifecycleCommandId } from "../../runs/lifecycle/run-record-service.js";
import { requestedParkedWriteRecheck } from "./run-execution-write.js";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RuntimeFlowNode, RuntimeScope } from "../../../models/workflow/graph.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { IdempotencyKeySchema } from "../../../rules/write-safety/write-safety.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { matchesFencedKey } from "../writes/write-resolution-binding.js";
import type { RunExecutionContext } from "./run-execution-contract.js";

export function authenticatePriorWrite(context: RunExecutionContext, node: Extract<RuntimeFlowNode, { kind: "transaction" }>,
  record: RunCheckpointRecord, scope: RuntimeScope) {
  const { deps, runId, envelope } = context;
  const commit = node.commit.uses;
  const input = commit.input.parse(node.commit.bind(scope));
  const key = IdempotencyKeySchema.parse(Reflect.apply(commit.writeSafety.idempotency.key, undefined, [input]));
  const outcome = TransactionOutcomeSchema.parse(record.output.value);
  const matches = deps.authority.withAuthorityTransaction?.(repositories => repositories.writeIntents.listByRun(runId).filter(intent => intent.status === "committed"
    && intent.runAttempt === envelope.attempt && intent.taskId === commit.id
    && intent.bindingProof.afterPrepareSpanPath === `${envelope.traceId}/${node.id}/prepare`
    && matchesFencedKey(key, node, intent) && outcome.disposition === "committed"
    && intent.confirmedAt === outcome.confirmedAt && canonicalJsonStringify(intent.completionProof) === canonicalJsonStringify(outcome.proof)));
  if (record.runId !== runId || record.attempt !== envelope.attempt || matches?.length !== 1) {
    throw new RunContinuationRefusedError("recheck-prior-write-unproved");
  }
}

function retainedRecord(record: RunCheckpointRecord | undefined, initial: RunExecutionContext["initial"],
  reference: ReturnType<typeof timelineCheckpointReference>) {
  if (record === undefined || canonicalJsonStringify(record.output.protectedBindings ?? []) !== canonicalJsonStringify(retainedRunProtectedBindings(initial))
    || canonicalJsonStringify(timelineCheckpointReference(record)) !== canonicalJsonStringify(reference)) {
    throw new RunContinuationRefusedError("recheck-checkpoint-unavailable");
  }
  return record;
}

function matchesSource(source: SourceGateResultRecord["source"], binding: ReturnType<GateSourceRuntime["bind"]>) {
  return source.attempt === binding.attempt && source.kind === binding.kind && source.sourceId === binding.sourceId
    && source.correlationKey === binding.correlationKey && source.correlationDigest === binding.correlationDigest;
}

function matchesApproval(repositories: AuthorityRepositories, initial: RunExecutionContext["initial"], gate: OperatorGateResultRecord) {
  if (findGateDecision(initial.envelope.workflow, gate.gateId)?.resolution.source !== "workbook-reference") {
    return repositories.commands.matchesGateApproval(gate);
  }
  const audit = repositories.commandAudits.findByCommand(gate.commandId);
  const change = audit?.versionChanges[0];
  if (audit?.completedAt !== gate.resolvedAt || audit.request.commandId !== gate.commandId || audit.versionChanges.length !== 1
    || change?.target.family !== "gate" || change.target.runId !== gate.runId || change.target.gateId !== gate.gateId
    || Number(change.before) !== gate.expectedVersion || change.after !== gate.expectedVersion + 1) return false;
  const choice = authenticateWorkbookReferenceExecution(repositories, initial);
  return choice !== undefined && canonicalJsonStringify(choice.gate) === canonicalJsonStringify(gate);
}

export function authenticateRecheckGate(
  context: { initial: RunExecutionContext["initial"]; deps: Pick<RunExecutionContext["deps"], "authority" | "gateSources"> },
  node: Extract<RuntimeFlowNode, { kind: "gate" }>, gate: GateResultRecord, evidence: { fencedAt: number; scope: RuntimeScope; source?: RunExecutionContext["initial"] },
) {
  const { deps, initial } = context;
  const source = evidence.source ?? initial;
  if (gate.runId !== source.envelope.runId || gate.nodeId !== node.id || String(gate.gateId) !== String(node.id)
    || Date.parse(gate.resolvedAt) > evidence.fencedAt || gate.checkpointFingerprint !== deriveGateResultCheckpointFingerprint(gate.result)) {
    throw new RunContinuationRefusedError("recheck-gate-unproved");
  }
  if (node.resolvedBy === "operator") {
    const approved = "commandId" in gate && deps.authority.withAuthorityTransaction?.(repositories => matchesApproval(repositories, initial, gate));
    if (!approved) throw new RunContinuationRefusedError("recheck-gate-approval-unproved");
    return;
  }
  if (!("source" in gate) || !deps.gateSources) throw new RunContinuationRefusedError("recheck-gate-source-unproved");
  const binding = deps.gateSources.bind(node, { run: source, canonicalInput: evidence.scope.input,
    dependencyOutputs: evidence.scope.outputs, parkedVersion: gate.expectedVersion });
  if (!matchesSource(gate.source, binding)) {
    throw new RunContinuationRefusedError("recheck-gate-source-mismatch");
  }
}

type Boundary = { confirmedNodes?: readonly string[]; fencedAt: number; stop: (id: string, payload: TimelineEventRecord["payload"]) => boolean };

function approvalBoundary(context: RunExecutionContext, repositories: AuthorityRepositories, gate: GateResultRecord,
  startNode: RuntimeFlowNode): Boundary | undefined {
  const { nodes, envelope, runId } = context;
  if (!("commandId" in gate) || gate.runId !== runId || envelope.dryRun || envelope.continuation !== undefined) return;
  const required = new Set<string>([gate.nodeId]);
  if (startNode.dependsOn.some(id => id === gate.nodeId)) required.add(startNode.id);
  for (const node of nodes.toReversed()) {
    if (required.has(node.id)) node.dependsOn.forEach(id => required.add(id));
  }
  const confirmedNodes = repositories.writeIntents.listByRun(runId).flatMap(intent => {
    if (intent.status !== "committed" || intent.resolution?.decision !== "present" || intent.runAttempt !== envelope.attempt
      || intent.resolution.expectedRunVersion >= gate.expectedVersion || Date.parse(intent.confirmedAt) > Date.parse(gate.resolvedAt)) return [];
    const { audit } = authenticateStoredParkedWriteRecheck(repositories, intent, intent.resolution);
    const nodeId = audit.writeResolution?.status === "parked" ? audit.writeResolution.recheck?.nodeId : undefined;
    return nodeId !== undefined && required.has(nodeId)
      && intent.bindingProof.afterPrepareSpanPath === `${envelope.traceId}/${nodeId}/prepare` ? [nodeId] : [];
  });
  if (confirmedNodes.length === 0) return;
  const resolved = lifecycleCommandId("timeline-gate-resolved", gate.commandId);
  return { confirmedNodes, fencedAt: Date.parse(gate.resolvedAt), stop: (id, event) => id === resolved && event.kind === "span"
    && event.event.t === "gate.resolved" && event.event.gate === gate.gateId && event.event.attempt === envelope.attempt };
}

function checkBoundary(context: RunExecutionContext, repositories: AuthorityRepositories, startNode: RuntimeFlowNode,
  gate?: GateResultRecord): Boundary | undefined {
  const { initial, envelope, descriptor, runId } = context;
  const request = startNode.kind === "transaction" ? requestedParkedWriteRecheck(repositories, initial, startNode) : undefined;
  if (request === undefined && gate !== undefined) return approvalBoundary(context, repositories, gate, startNode);
  if (request?.command.type !== "recheck-write") return;
  const { intent } = request;
  if (intent.bindingProof.afterPrepareSpanPath !== `${envelope.traceId}/${startNode.id}/prepare`
    || intent.workflowId !== descriptor.id || intent.itemId !== envelope.itemId) throw new RunContinuationRefusedError("recheck-node-owner-mismatch");
  return { fencedAt: Date.parse(intent.fencedAt), stop: (_, payload) => payload.kind === "write-parked"
    && payload.writeIntentId === intent.writeIntentId && payload.generation === intent.generation && payload.nodeId === startNode.id
    && payload.traceId === envelope.traceId && payload.runId === runId && payload.attempt === envelope.attempt && payload.workflow === descriptor.id };
}

export function recheckInputs(context: RunExecutionContext, startIndex: number | undefined, startNode: RuntimeFlowNode | undefined, gate?: GateResultRecord) {
  const { deps, initial, claim, descriptor, envelope, runId, nodes } = context;
  if (startNode === undefined || startNode.kind !== "transaction" && gate === undefined) return;
  return deps.authority.withAuthorityTransaction?.(repositories => {
    const boundary = checkBoundary(context, repositories, startNode, gate);
    if (boundary === undefined) return;
    const ancestors = new Set(nodes.slice(0, startIndex).filter(node => node.kind === "task" || node.kind === "transaction").map(node => node.id));
    const checkpoints = new Map<string, RunCheckpointRecord>();
    const { fencedAt } = boundary;
    const matches = (payload: { runId: string; workflow: string; attempt: number }, writtenAt: string, occurredAt: string) =>
      payload.runId === runId && payload.workflow === descriptor.id && payload.attempt === envelope.attempt
        && !(Date.parse(occurredAt) > fencedAt || Date.parse(writtenAt) > fencedAt);
    const collect = (page: ReturnType<typeof repositories.timelineEvents.page>) => {
      for (const { eventId, source, payload, occurredAt } of page) {
        if (source.kind !== "native") continue;
        if (boundary.stop(eventId, payload)) return true;
        if (payload.kind !== "checkpoint-recorded" && payload.kind !== "checkpoint-replayed") continue;
        const reference = payload.checkpoint;
        if (!matches(payload, reference.writtenAt, occurredAt)
          || payload.claimGeneration >= claim.claimGeneration
          || !ancestors.has(reference.nodeId)) continue;
        const expected = payload.kind === "checkpoint-recorded" ? deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(reference))
          : lifecycleCommandId("timeline-checkpoint-replayed", { runId, nodeId: reference.nodeId, claimGeneration: payload.claimGeneration });
        if (eventId !== expected) throw new RunContinuationRefusedError("recheck-replay-identity-mismatch");
        const record = repositories.runCheckpoints.get({ workflowId: descriptor.id, itemId: envelope.itemId,
          nodeId: reference.nodeId, attempt: reference.attempt, claimGeneration: reference.claimGeneration });
        checkpoints.set(reference.nodeId, retainedRecord(record, initial, reference));
      }
      return false;
    };
    for (let after = 0; ;) {
      const page = repositories.timelineEvents.page({ runId, after, limit: 1000 });
      if (collect(page)) return { checkpoints, fencedAt, confirmedNodes: boundary.confirmedNodes, active: boundary.confirmedNodes === undefined };
      const last = page.at(-1);
      if (last === undefined || page.length < 1000) throw new RunContinuationRefusedError("recheck-park-unavailable");
      after = last.cursor;
    }
  });
}
