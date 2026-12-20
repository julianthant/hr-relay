import { deriveGateResultCheckpointFingerprint, type GateResultRecord } from "../../../models/workflow/gates.js";
import { timelineCheckpointReference } from "../../../models/events/timeline.js";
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

export function authenticateRecheckGate(context: RunExecutionContext, gate: GateResultRecord, fencedAt: number) {
  const { deps, runId, envelope } = context;
  if (gate.runId !== runId || Date.parse(gate.resolvedAt) > fencedAt || gate.checkpointFingerprint !== deriveGateResultCheckpointFingerprint(gate.result)) {
    throw new RunContinuationRefusedError("recheck-gate-unproved");
  }
  if ("source" in gate) {
    if (gate.source.attempt !== envelope.attempt) throw new RunContinuationRefusedError("recheck-gate-source-mismatch");
    return;
  }
  const approved = deps.authority.withAuthorityTransaction?.(repositories => {
    const command = repositories.commands.get(gate.commandId);
    const audit = repositories.commandAudits.findByCommand(gate.commandId);
    return command !== undefined && (command.family === "gate" && command.type === "resolve-gate"
      || command.family === "run" && command.type === "resolve-workbook-reference-row")
      && command.target.runId === runId && command.target.gateId === gate.gateId && command.target.expectedVersion === gate.expectedVersion
      && command.requestedBy === gate.resolvedBy && audit?.result.state === "applied" && audit.completedAt === gate.resolvedAt
      && canonicalJsonStringify(audit.request) === canonicalJsonStringify(command)
      && (command.type !== "resolve-gate" || canonicalJsonStringify(command.payload.result) === canonicalJsonStringify(gate.result));
  });
  if (!approved) throw new RunContinuationRefusedError("recheck-gate-approval-unproved");
}

export function recheckInputs(context: RunExecutionContext, startIndex: number | undefined, startNode: RuntimeFlowNode | undefined) {
  const { deps, initial, claim, descriptor, envelope, runId, nodes } = context;
  return startNode?.kind !== "transaction" ? undefined : deps.authority.withAuthorityTransaction?.(repositories => {
    const request = requestedParkedWriteRecheck(repositories, initial, startNode);
    if (request?.command.type !== "recheck-write") return undefined;
    const { intent } = request;
    if (intent.bindingProof.afterPrepareSpanPath !== `${envelope.traceId}/${startNode.id}/prepare`
      || intent.workflowId !== descriptor.id || intent.itemId !== envelope.itemId) throw new RunContinuationRefusedError("recheck-node-owner-mismatch");
    const ancestors = new Set(nodes.slice(0, startIndex).filter(node => node.kind === "task" || node.kind === "transaction").map(node => node.id));
    const checkpoints = new Map<string, RunCheckpointRecord>();
    const fencedAt = Date.parse(intent.fencedAt);
    const matches = (payload: { runId: string; workflow: string; attempt: number }, writtenAt: string, occurredAt: string) =>
      payload.runId === runId && payload.workflow === descriptor.id && payload.attempt === envelope.attempt
        && !(Date.parse(occurredAt) > fencedAt || Date.parse(writtenAt) > fencedAt);
    const parked = (payload: { writeIntentId: string; generation: number; nodeId: string; traceId: string; runId: string; attempt: number; workflow: string }) =>
      payload.writeIntentId === intent.writeIntentId && payload.generation === intent.generation && payload.nodeId === startNode.id
        && payload.traceId === envelope.traceId && payload.runId === runId && payload.attempt === envelope.attempt && payload.workflow === descriptor.id;
    const collect = (page: ReturnType<typeof repositories.timelineEvents.page>) => {
      for (const { eventId, source, payload, occurredAt } of page) {
        if (source.kind !== "native") continue;
        if (payload.kind === "write-parked" && parked(payload)) return true;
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
      if (collect(page)) return { checkpoints, fencedAt };
      const last = page.at(-1);
      if (last === undefined || page.length < 1000) throw new RunContinuationRefusedError("recheck-park-unavailable");
      after = last.cursor;
    }
  });
}
