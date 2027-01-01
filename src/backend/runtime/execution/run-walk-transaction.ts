import { deliverSettlementDiagnostic } from "./settlement-diagnostics.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import { readRunCheckpoint, RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { DryRunSampleSchema, type DryRunBinding } from "../../../models/workflow/dry-run.js";
import { z } from "zod";
import { TaskError } from "../../../workflow-kit/errors.js";
import type { TaskLogger } from "../../../workflow-kit/task.js";
import { JsonValueSchema, canonicalJsonStringify, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { TransactionDryRunPreviewSchema, TransactionOutcomeSchema, type TransactionDryRunPreview } from "../../../rules/write-safety/write-safety-primitives.js";
import type { RuntimeFlowNode, RuntimeScope } from "../../../models/workflow/graph.js";
import { rethrowIfOwnerLost } from "../../runs/lifecycle/run-record-service.js";
import { RunAbandonedError, RunExecutionOutcomeSchema } from "./run-execution-outcome.js";
import { isUnreadableSave, readEarlierSave, WriteParkedError } from "./run-execution-write.js";
import { VerifiedWriteDispositionSchema, WriteProofSourceSchema } from "../../../models/write-safety/write-resolution.js";
import type { Walk } from "./run-walk-state.js";

function verifyTransaction(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "transaction" }>, transactionScope: RuntimeScope) {
  const { deps, envelope, runId } = walk.context;
  const { boundAt, sourceScopeFor, reachesChild } = walk.preparedPlan;
  if (!envelope.dryRun && envelope.continuation !== undefined) {
    const settled = readEarlierSave(node.commit.uses.id, () => readRunCheckpoint(deps.authority.authority, envelope, String(node.id), true));
    const checkpoint = settled?.runId === runId && envelope.injected === undefined && !reachesChild(node.dependsOn) ? undefined : settled;
    if (checkpoint !== undefined) {
      const originalScope = sourceScopeFor(checkpoint.runId, node.dependsOn, boundAt(checkpoint), { reader: node.id });
      const mappings = (scope: RuntimeScope) => ({ prepare: node.prepare.uses.input.parse(node.prepare.bind(scope)),
        commit: node.commit.uses.input.parse(node.commit.bind(scope)) });
      if (canonicalJsonStringify(mappings(originalScope)) !== canonicalJsonStringify(mappings(transactionScope))) {
        throw new RunContinuationRefusedError("run-continuation-transaction-input-mismatch");
      }
    }
  }
}

async function previewTransaction(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "transaction" }>, transactionScope: RuntimeScope, options: { captureLog: Pick<TaskLogger, "warn">; previewBinding?: DryRunBinding }) {
  const { deps, claim, descriptor, envelope, runId, getRun, input, runSpanIdentity, emit } = walk.context;
  const { dryRunSteps, previewOnly } = walk.state;
  const { failNode, interruptBeforeFence, runTransactionOperation } = walk;
  const { captureLog, previewBinding } = options;
  const samples = [...(previewBinding?.samples ?? [])];
  for (const sample of samples) deps.taskNotes?.emitRunLog({ workflow: descriptor.id,
    address: { runId, attempt: envelope.attempt, traceId: envelope.traceId, spanPath: `${envelope.traceId}/${node.id}/prepare` },
    level: "step", message: "dry-run sample", fields: { field: sample.field, value: canonicalJsonStringify(sample.value) },
  }, getRun());
  let preview: TransactionDryRunPreview;
  try {
    preview = TransactionDryRunPreviewSchema.parse(await runTransactionOperation(node, () => deps.writeSequencer!.executeDryRun({
      descriptor, node, run: getRun(), claim,
      scope: transactionScope,
      dryRun: true, captureLog,
      ...(previewBinding === undefined ? {} : { previewBinding }),
      signal: input.signal,
    })));
  } catch (error) {
    rethrowIfOwnerLost(error);
    if (error instanceof WorkerLogChannelError) throw error;
    if (error instanceof RunAbandonedError) throw error;
    interruptBeforeFence(node.id);
    return await failNode(node, node.commit.uses.id, error);
  }
  dryRunSteps.set(String(node.id), { nodeId: node.id, state: "transaction-preview", preview, samples: preview.outcome.state === "would-prepare" ? samples : [] });
  previewOnly.add(String(node.id));
  deliverSettlementDiagnostic(() => emit({
    t: "transaction.previewed",
    ...runSpanIdentity,
    node: node.id,

    subject: preview.outcome.state === "would-prepare"
      ? preview.outcome.subject.state
      : "not-observed",
    externalCommit: "none",
  }), deps.log);
}

async function settleTransaction(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "transaction" }>, transactionScope: RuntimeScope, captureLog: Pick<TaskLogger, "warn">) {
  const { deps, claim, descriptor, envelope, runId, getRun, input } = walk.context;
  const { outputs, checkpointRecords } = walk.state;
  const { runTransactionOperation } = walk;
  const raw = await runTransactionOperation(node, () => deps.writeSequencer!.executeTransaction({
    descriptor, node, run: getRun(), claim,
    scope: transactionScope,
    dryRun: false, captureLog,
    signal: input.signal,
  }));
  const OutcomeSchema = z.strictObject({
    disposition: VerifiedWriteDispositionSchema,
    proofSource: WriteProofSourceSchema,
    output: node.commit.uses.output,
    proof: JsonValueSchema,
  });
  const settled = JsonValueSchema.parse(OutcomeSchema.parse(raw));
  outputs[String(node.id)] = settled;

  const stored = readEarlierSave(node.commit.uses.id, () => readRunCheckpoint(deps.authority.authority, envelope, String(node.id)));
  if (stored === undefined) {
    throw new Error(
      `transaction node "${node.id}" settled but run ${runId} has no durable checkpoint for it; `
      + "beat ⑦ writes one in the same authority transaction as the settlement",
    );
  }
  const record = stored;
  const decode = () => {
    const storedOutcome = TransactionOutcomeSchema.parse(record.output.value);
    return JsonValueSchema.parse(OutcomeSchema.parse({
      disposition: storedOutcome.disposition,
      proofSource: storedOutcome.proofSource,
      output: storedOutcome.output.value,
      proof: storedOutcome.proof.value,
    }));
  };
  const projected = record.runId === runId || envelope.continuation !== undefined ? decode() : readEarlierSave(node.commit.uses.id, decode);
  if (canonicalJsonStringify(projected) !== canonicalJsonStringify(settled)) {
    throw new Error(
      `transaction node "${node.id}" durable checkpoint does not carry the settlement `
      + `the sequencer reported for run ${runId}`,
    );
  }
  checkpointRecords.set(String(node.id), record);
}

async function transactionFailure(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "transaction" }>, error: unknown) {
  const { deps, runId, getRun, requireOriginalClaim } = walk.context;
  const { failNode, interruptBeforeFence } = walk;
  rethrowIfOwnerLost(error);
  if (error instanceof WorkerLogChannelError) throw error;
  if (error instanceof RunAbandonedError) throw error;
  if (error instanceof WriteParkedError) {

    const parked = getRun();
    if (parked.lifecycle.state !== "parked-write"
      || parked.lifecycle.writeIntentId !== error.writeIntentId
      || parked.lifecycle.intentGeneration !== error.intentGeneration) {
      throw new Error(
        `transaction node "${node.id}" raised WriteParkedError for intent ${error.writeIntentId} `
        + `generation ${String(error.intentGeneration)}, but run ${runId} is `
        + `"${parked.lifecycle.state}" in authority; the park signal does not match durable state`,
        { cause: error },
      );
    }
    return RunExecutionOutcomeSchema.parse({
      state: "parked-write",
      runId,
      writeIntentId: error.writeIntentId,
      intentGeneration: error.intentGeneration,
      code: error.parkCode,
    });
  }
  if (deps.authority.withAuthorityTransaction?.(repositories =>
    repositories.writeIntents.listByRun(runId).some(intent => intent.status === "attempting")) === true) {
    requireOriginalClaim(getRun());
    throw error;
  }
  interruptBeforeFence(node.id);
  return await failNode(node, node.commit.uses.id, error);
}

function readFacts(value: JsonValue | undefined) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return canonicalJsonStringify(value ?? null);
  return canonicalJsonStringify(Object.fromEntries(Object.entries(value).filter(([field]) => field !== "observedAt")));
}

async function repeatExpiredReads(walk: Walk, confirmed: RuntimeFlowNode) {
  const { transitionTo, runningLifecycle, checkCancellation } = walk.context;
  const { outputs, scopeFor } = walk.state;
  const { startAt, repeatedReads } = walk.preparedPlan;
  if (confirmed.id !== startAt) return;
  for (const node of repeatedReads) {
    if (node.kind !== "task") throw new Error(`expired read "${node.id}" is not a task`);
    walk.interruptBeforeFence(node.id);
    checkCancellation();
    const filedWith = readFacts(outputs[node.id]);
    await transitionTo(runningLifecycle(node.id));
    const outcome = await walk.executeTaskNode(node, scopeFor(node.dependsOn));
    if (outcome !== undefined) return outcome;
    if (readFacts(outputs[node.id]) !== filedWith) {
      return await walk.failNode(node, node.uses.id, new TaskError(node.uses.id, "RESUME_VALIDATION_FAILED",
        `"${node.id}" changed after "${confirmed.id}" was filed; later steps were not started`));
    }
  }
}

export async function executeTransaction(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "transaction" }>) {
  const { deps, descriptor, envelope, runId, getRun, transitionTo, runningLifecycle } = walk.context;
  const { scopeFor, previewOnly } = walk.state;
  const { failNode, markUnavailable } = walk;
  await transitionTo(runningLifecycle(node.id));
  if (deps.writeSequencer === undefined) {
    return await failNode(node, node.commit.uses.id, new TaskError(
      node.commit.uses.id,
      "capability-unavailable",
      `transaction node "${node.id}" requires the ref write-safety write sequencer, which is not wired; `
      + "refusing to skip a write node",
    ));
  }
  const transactionScope = scopeFor(node.dependsOn);
  try {
    verifyTransaction(walk, node, transactionScope);
  } catch (error) {
    if (!isUnreadableSave(error)) throw error;
    return transactionFailure(walk, node, error);
  }
  let previewBinding: DryRunBinding | undefined;
  if (envelope.dryRun) {
    try {
      previewBinding = node.previewBind?.(transactionScope);
      if (previewBinding !== undefined) previewBinding = { ...previewBinding, samples: previewBinding.samples.map(sample => DryRunSampleSchema.parse(sample)) };
    }
    catch (error) { if (error instanceof WorkerLogChannelError) throw error; return await failNode(node, node.prepare.uses.id, error); }
    if (node.dependsOn.some(id => previewOnly.has(String(id))) && previewBinding === undefined) {
      markUnavailable(node);
      return;
    }
  }
  try {
    const captureLog: Pick<TaskLogger, "warn"> = {
      warn(message, fields) {
        deps.log.warn(message, fields);
        deps.taskNotes?.emitRunLog({ workflow: descriptor.id,
          address: { runId, attempt: envelope.attempt, traceId: envelope.traceId,
            spanPath: `${envelope.traceId}/${String(node.id)}/commit` },
          level: "warn", message, fields,
        }, getRun());
      },
    };
    if (envelope.dryRun) return await previewTransaction(walk, node, transactionScope, { captureLog, previewBinding });
    await settleTransaction(walk, node, transactionScope, captureLog);
  } catch (error) {
    return transactionFailure(walk, node, error);
  }
  return repeatExpiredReads(walk, node);
}
