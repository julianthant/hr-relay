import { deliverSettlementDiagnostic, flushSettlementDiagnostics } from "./settlement-diagnostics.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { commitGeneratedCheckpoint, generatedUpdateId, pendingGeneratedUpdateIds } from "../../logs/generated-artifact-projection.js";
import { shouldRetryTaskFailure } from "../policies/task-retry.js";
import { CURRENT_DIAGNOSTIC_SAFETY_VERSION } from "../../../models/trust/failure.js";
import { browserLoginFailure } from "../../systems/browser-shared/login-contract.js";
import { TaskError, taskErrorCause, wrapUnhandledTaskError } from "../../../workflow-kit/errors.js";
import type { AnyTask } from "../../../workflow-kit/task.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { SessionNeed } from "../../../models/sessions/session.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { deriveArtifactProjectionRows } from "../../../models/workflow/artifact-projection.js";
import type { RuntimeScope } from "../../../models/workflow/graph.js";
import type { FailureEvidenceCause } from "./run-failure.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import type { TaskRuntimeNode } from "./run-execution-contract.js";
import { RunAbandonedError } from "./run-execution-outcome.js";
import type { TaskEnvironment } from "./task-evidence.js";
import { invokeTask, waitForBackoff, type ProviderInvocationContext, type TaskCapabilityWiring } from "./run-execution-task.js";

function projectionTools(env: TaskEnvironment) {
  const { descriptor } = env.context;
  const projectionsFor = (nodeId: string) =>
    (descriptor.artifactProjections ?? []).filter((spec) => String(spec.source.nodeId) === nodeId);
  const dryRunProjectionRefusal = (node: TaskRuntimeNode) =>
    new Error(`node "${node.id}" declares a durable artifact projection, which a dry run must never reach`);
  return { projectionsFor, dryRunProjectionRefusal };
}

function retainProjectionStep(env: TaskEnvironment, node: TaskRuntimeNode, record: RunCheckpointRecord) {
  const { deps, envelope, runId, retainTaskStep } = env.context;
  if (record.runId === runId && record.attempt === envelope.attempt) {
    const prefix = `${envelope.traceId}/${node.id}#${String(record.claimGeneration)}.`;
    const prior = deps.authority.authority.runStateFacts.list(runId).findLast(({ fact }) =>
      "execution" in fact && fact.attempt === record.attempt && fact.execution.startsWith(prefix));
    if (prior?.fact.kind === "step-started") retainTaskStep({ fact: prior.fact });
  }
}

async function resumePendingProjections(env: TaskEnvironment, node: TaskRuntimeNode, record: RunCheckpointRecord) {
  const { deps, input, envelope, runId, pauseAtBoundary, transitionTo, taskStepPending, finishTaskStep, runningLifecycle } = env.context;
  const { abortReason, failNode } = env;
  const { projectionsFor, dryRunProjectionRefusal } = projectionTools(env);
  const specs = projectionsFor(String(node.id));
  if (specs.length === 0) return undefined;
  if (envelope.dryRun) return await failNode(node, node.uses.id, dryRunProjectionRefusal(node));
  try {
    const withTransaction = deps.authority.withAuthorityTransaction?.bind(deps.authority);
    if (withTransaction === undefined) throw new Error("generated-artifact-replay-requires-transaction");
    const pending = withTransaction(repositories => pendingGeneratedUpdateIds(repositories, record, specs));
    if (pending.length === 0) return undefined;
    retainProjectionStep(env, node, record);
    await transitionTo(runningLifecycle(node.id));
    pauseAtBoundary();
    if (input.signal.aborted) throw abortReason(`run ${runId} was aborted during artifact replay`);
    const projector = deps.artifactProjector;
    if (projector === undefined) {
      throw new Error(
        `node "${node.id}" replays a checkpoint with ${String(pending.length)} unacknowledged artifact `
        + "outbox rows, and this composition wires no artifact sink projector",
      );
    }
    await projector.projectOutbox(pending, () => finishTaskStep("done"));
    if (taskStepPending()) throw new Error("artifact-step-completion-unsettled");
    await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
  } catch (error) {
    if (error instanceof WorkerLogChannelError) throw error;
    if (error instanceof RunAbandonedError || error instanceof RunContinuationRefusedError) throw error;
    if (input.signal.aborted) throw abortReason(`run ${runId} was aborted during artifact replay`);
    pauseAtBoundary();
    return await failNode(node, node.uses.id, error);
  }
  return undefined;
}

type Attempt = { node: TaskRuntimeNode; scope: RuntimeScope; task: AnyTask; capabilityWiring: TaskCapabilityWiring;
  declaredProjections: ReturnType<ReturnType<typeof projectionTools>["projectionsFor"]>;
  refreshedMember: boolean; refreshedRetained: boolean; need: SessionNeed | undefined; attempts: number; backoffMs: number };
async function project(env: TaskEnvironment, attempt: Attempt, record: RunCheckpointRecord) {
  const { deps, runId, instant, taskStepPending, finishTaskStep } = env.context;
  const { node, declaredProjections } = attempt;
  const withTransaction = deps.authority.withAuthorityTransaction?.bind(deps.authority);
  const projector = deps.artifactProjector;
  if (withTransaction === undefined || projector === undefined) {
    throw new Error(`node "${node.id}" projection wiring disappeared between refusal check and commit`);
  }
  const derived = deriveArtifactProjectionRows({
    specs: declaredProjections,
    nodeId: String(node.id),
    outputValue: record.output.value,
    runId: record.runId,
  });
  const outboxRows = derived.map((row) => ({
    outboxId: generatedUpdateId(record, row),
    artifactId: deps.ids.uuid(),
    projectionId: row.projectionId,
    stableKeyFingerprint: row.stableKeyFingerprint,
    keyValues: row.keyValues,
    sinkId: row.sinkId,
    sourceRunId: runId,
    sourceNodeId: String(node.id),
    state: "pending",
    payload: { schemaHash: record.output.schemaHash, value: row.value },
    createdAt: instant(),
  }));

  commitGeneratedCheckpoint({withTransaction, checkpoint:record, updates:outboxRows,
    ...(deps.publishCheckpoint === undefined ? {} : { publish: deps.publishCheckpoint })});
  await projector.projectOutbox(outboxRows.map(row => row.outboxId), () => finishTaskStep("done"));
  if (taskStepPending()) throw new Error("artifact-step-completion-unsettled");
}

async function commitTask(env: TaskEnvironment, attempt: Attempt, record: RunCheckpointRecord) {
  const { deps, pauseAtBoundary, finishTaskStep } = env.context;
  const { accounting, assertAccounting, outputs, checkpointRecords } = env.state;
  const { memberRetry } = env.preparedPlan;
  const { node, declaredProjections, refreshedMember, refreshedRetained } = attempt;
  const value = JsonValueSchema.parse(record.output.value);
  const refreshAccounting = refreshedRetained || refreshedMember || accounting?.plan.recompute.includes(String(node.id));
  if (refreshAccounting || declaredProjections.length === 0) {
    if (refreshAccounting) pauseAtBoundary();
    if (deps.authority.withAuthorityTransaction === undefined) {
      throw new Error(refreshAccounting ? "delegation-accounting-transaction-unavailable" : "checkpoint-completion-transaction-unavailable");
    }
    deps.authority.withAuthorityTransaction(repositories => {
      if (refreshAccounting) {
        assertAccounting();
        if (refreshedRetained) accounting?.assertRetained(record);
        if (refreshedMember) memberRetry?.assertRetained(record.output);
      }
      repositories.runCheckpoints.insert(record);
      deps.publishCheckpoint?.(repositories, record);
      finishTaskStep("done");
    });
  } else {
    await project(env, attempt, record);
  }
  checkpointRecords.set(String(node.id), record);
  outputs[String(node.id)] = value;
}

async function startAttempt(env: TaskEnvironment, attempt: Attempt, taskAttempt: number) {
  const { deps, claim, envelope, instant, transitionTo, runningLifecycle, runSpanIdentity, emit, labelOf } = env.context;
  const { node, need } = attempt;
  const contract = attempt.node.uses;
  const spanPath = taskSpanPath(envelope.traceId, node.id, taskAttempt, claim.claimGeneration);
  const startedAt = instant(), name = labelOf(node);
  await transitionTo(runningLifecycle(node.id), {
    fact: { kind: "step-started", attempt: envelope.attempt, execution: spanPath, at: startedAt, name },
    deliver: (outcome, at) => emit({
      t: "span.ended", kind: "task", ts: at, ...runSpanIdentity, spanPath, parentSpanPath: runSpanIdentity.spanPath,
      outcome,
      ...(outcome !== "failed" ? {} : { diagnosticSafetyVersion: CURRENT_DIAGNOSTIC_SAFETY_VERSION,
        errorSummary: `task ${contract.id} failed; inspect its structured failure record` }),
    }),
  });
  deliverSettlementDiagnostic(() => emit({
    t: "span.started", kind: "task", ts: startedAt,
    ...runSpanIdentity, spanPath, parentSpanPath: runSpanIdentity.spanPath,
    name,
    ...(need === undefined ? {} : { system: need.system }),
  }), deps.log);
  return spanPath;
}

async function handleFailure(env: TaskEnvironment, attempt: Attempt, error: unknown, details: { taskAttempt: number; failureCauses: FailureEvidenceCause[] }) {
  const { deps, input, runId, taskStepPending, finishTaskStep } = env.context;
  const { abortReason, failNode } = env;
  const { node, attempts, backoffMs } = attempt;
  const { taskAttempt, failureCauses } = details;
  const contract = attempt.node.uses;
  if (!taskStepPending()) throw error;
  if (input.signal.aborted) {
    throw abortReason(`run ${runId} was aborted during ${contract.id}`);
  }
  if (error instanceof WorkerLogChannelError) throw error;
  if (error instanceof RunAbandonedError || error instanceof RunContinuationRefusedError) throw error;
  const loginFailure = browserLoginFailure(error);
  const nestedTaskError = taskErrorCause(error);
  const taskError = error instanceof TaskError ? error : nestedTaskError?.code === "BROWSER_SCREENSHOT_CAPTURE_FAILED"
    ? new TaskError(contract.id, nestedTaskError.code, "The browser screenshot could not be captured or saved.", { cause: error })
    : loginFailure !== undefined
    ? new TaskError(contract.id, loginFailure.code, loginFailure.message, { cause: error })
    : wrapUnhandledTaskError(contract.id, error);
  const retryable = shouldRetryTaskFailure(taskError.transient, taskAttempt, attempts);
  if (!retryable) {
    return await failNode(node, contract.id, taskError, failureCauses);
  }
  if (deps.authority.withAuthorityTransaction === undefined) throw new Error("run-step-transaction-unavailable", { cause: error });
  deps.authority.withAuthorityTransaction(() => finishTaskStep("failed"));
  await waitForBackoff(env, backoffMs);
}

async function runAttempts(env: TaskEnvironment, attempt: Attempt) {
  const { deps } = env.context;
  const { node, task, scope, capabilityWiring, need, attempts } = attempt;
  const contract = attempt.node.uses;
  for (let taskAttempt = 1; taskAttempt <= attempts; taskAttempt += 1) {
    const spanPath = await startAttempt(env, attempt, taskAttempt);
    const failureCauses: FailureEvidenceCause[] = [];
    try {
      const record = await invokeTask(env, { node, task, scope, need, capabilityWiring, spanPath, failureCauses });
      await commitTask(env, attempt, record);
    } catch (error) {
      const outcome = await handleFailure(env, attempt, error, { taskAttempt, failureCauses });
      if (outcome !== undefined) return outcome;
      continue;
    }
  await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
    return undefined;
  }
  throw new Error(`task ${contract.id} exhausted its retry loop without a terminal decision`);
}

async function executeTaskNode(env: TaskEnvironment, node: TaskRuntimeNode, scope: RuntimeScope) {
  const { deps, envelope, runId } = env.context;
  const { taskIndex } = env.state;
  const { failNode } = env;
  const contract = node.uses;
  const task = taskIndex.get(contract.id);
  if (task === undefined) {
    return await failNode(node, contract.id, new Error(`no store implements ${contract.id}`));
  }
  if (task.contract !== contract) {
    return await failNode(node, contract.id, new Error(
      `store task ${contract.id} binds a different contract object than the descriptor imports`,
    ));
  }
  if (contract.artifacts !== undefined && deps.artifacts === undefined) {
    return await failNode(node, contract.id, new Error(
      `${contract.id} declares content-addressed artifacts, and this composition wires no artifact writer`,
    ));
  }
  let providerInvocation: ProviderInvocationContext | undefined;
  if (contract.providers !== undefined && contract.providers.length > 0) {
    const wiring = deps.providers;
    if (wiring === undefined) {
      return await failNode(node, contract.id, new Error(
        `${contract.id} requires provider capabilities, and this composition wires no admitted provider client`,
      ));
    }

    const storedSnapshot = wiring.configSnapshots.get(envelope.configSnapshotId);
    if (storedSnapshot === undefined) {
      return await failNode(node, contract.id, new Error(
        `run ${runId} retained config snapshot ${envelope.configSnapshotId} is absent from authority; `
        + `refusing to admit ${contract.id} provider calls without the exact stored snapshot`,
      ));
    }
    providerInvocation = Object.freeze({ wiring, storedSnapshot });
  }
  const capabilityWiring: TaskCapabilityWiring = Object.freeze({
    ...(providerInvocation === undefined ? {} : { providers: providerInvocation }),
    ...(contract.artifacts === undefined || deps.artifacts === undefined
      ? {}
      : { artifacts: deps.artifacts }),
  });
  return scheduleTask(env, { node, scope, task, capabilityWiring });
}

function scheduleTask(env: TaskEnvironment, inputTask: Pick<Attempt, "node" | "task" | "scope" | "capabilityWiring">) {
  const { deps, envelope } = env.context;
  const { accounting } = env.state;
  const { memberRetry } = env.preparedPlan;
  const { failNode } = env;
  const { task, node } = inputTask;
  const contract = node.uses;
  const { projectionsFor, dryRunProjectionRefusal } = projectionTools(env);
  const declaredProjections = projectionsFor(String(node.id));
  if (envelope.dryRun && declaredProjections.length > 0) return failNode(node, contract.id, dryRunProjectionRefusal(node));
  if (declaredProjections.length > 0 && deps.artifactProjector === undefined) {
    return failNode(node, contract.id, new Error(
      `node "${node.id}" declares a durable artifact projection, and this composition wires no `
      + "artifact sink projector",
    ));
  }
  if (declaredProjections.length > 0 && deps.authority.withAuthorityTransaction === undefined) {
    return failNode(node, contract.id, new Error(
      `node "${node.id}" declares a durable artifact projection, whose checkpoint and outbox rows `
      + "must commit atomically — and this authority exposes no transaction",
    ));
  }

  const refreshedMember = memberRetry?.nodeId === node.id;
  const refreshedRetained = node.replay === "always-rerun" && accounting?.plan.retain.includes(String(node.id)) === true;
  const attempts = task.impl.retry?.attempts ?? 1;
  const backoffMs = task.impl.retry?.backoffMs ?? 0;
  const need = task.impl.sessions[0];
  return runAttempts(env, { ...inputTask, declaredProjections, refreshedMember, refreshedRetained, attempts, backoffMs, need });
}

export function createTaskExecution(env: TaskEnvironment) {
  return {
    projectionsFor: projectionTools(env).projectionsFor,
    resumePendingProjections: (node: TaskRuntimeNode, record: RunCheckpointRecord) => resumePendingProjections(env, node, record),
    executeTaskNode: (node: TaskRuntimeNode, scope: RuntimeScope) => executeTaskNode(env, node, scope),
  };
}
