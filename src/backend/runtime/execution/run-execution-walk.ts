import { deliverSettlementDiagnostic, flushSettlementDiagnostics } from "./settlement-diagnostics.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import { readContinuationGate, RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { wrapUnhandledTaskError } from "../../../workflow-kit/errors.js";
import { workflowDryRunSupport, workflowPreviewDependencyIds, workflowTerminalResultExecution } from "../../../workflow-kit/workflow.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { GateIdSchema, type NodeId } from "../../../rules/identity/ids.js";
import { RunLifecycleSchema, type RunRecord } from "../../../models/run/record.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { evaluateNodeCondition } from "../../../models/workflow/node-condition.js";
import { buildRunPreviewResult, buildRunResult } from "../../runs/lifecycle/run-result.js";
import { AnyRunPreviewStepSchema, type RunResultRecord, type TerminalDependencyEvidence } from "../../../models/run/result.js";
import { buildTerminalAuthorization } from "../../runs/lifecycle/terminal-authorization.js";
import { lifecycleCommandId, requireLifecycleApplied } from "../../runs/lifecycle/run-record-service.js";
import type { RunExecutionContext, RunExecutionState } from "./run-execution-contract.js";
import { RunExecutionOutcomeSchema, RunTerminalAdmissionLostError, type RunExecutionOutcome } from "./run-execution-outcome.js";
import type { RunExecutionPlan } from "./run-execution-plan.js";
import { createWalk, type Walk, type Entry } from "./run-walk-state.js";
import { executeChild } from "./run-walk-child.js";
import { executeTransaction } from "./run-walk-transaction.js";
import { plannedStep } from "./run-walk-replay.js";

function dependencies(walk: Walk) {
  const { checkpointRecords, childResultEvidence, gateResultEvidence, skippedReasons, assertedRecords } = walk.state;
  const dependencyEvidenceFor = (
    nodeIds: readonly NodeId[],
    purpose: string,
  ): readonly TerminalDependencyEvidence[] => nodeIds.map((dependency) => {
    const child = childResultEvidence.get(String(dependency));
    if (child !== undefined) return child;
    const gate = gateResultEvidence.get(String(dependency));
    if (gate !== undefined) return gate;
    const asserted = assertedRecords.get(String(dependency));
    if (asserted !== undefined) {
      return { state: "asserted" as const, nodeId: dependency, step: asserted.step, assertedAt: asserted.assertedAt, output: asserted.output };
    }
    const record = checkpointRecords.get(String(dependency));
    if (record !== undefined) return { state: "resolved" as const, nodeId: dependency, checkpoint: record };
    const reason = skippedReasons.get(String(dependency));
    if (reason !== undefined) return { state: "not-run" as const, nodeId: dependency, reason };
    throw new Error(
      `${purpose} dependency "${dependency}" has neither a checkpoint-backed output nor a closed not-run reason`,
    );
  });
  return dependencyEvidenceFor;
}

function success(walk: Walk) {
  const { deps, descriptor, runId, requireOriginalClaim, checkCancellation } = walk.context;
  const { accounting, assertAccounting } = walk.state;
  const settleSuccess = async (
    current: RunRecord,
    built: Readonly<{ record: RunResultRecord; authorization: object }>,
  ): Promise<RunExecutionOutcome> => {
    checkCancellation();
    requireOriginalClaim(current);
    const authorization = buildTerminalAuthorization({
      run: current,
      authorizedAt: built.record.createdAt,
      consequence: { kind: "done", result: built.record },
    });
    const settle = () => {
      assertAccounting();
      const outcome = deps.lifecycle.terminalize({ kind: "success",
        commandId: lifecycleCommandId("success", { runId, resultDigest: built.record.resultDigest,
          ...(current.delegationRefresh === undefined ? {} : { refreshCommandId: current.delegationRefresh.commandId, claimGeneration: current.claimGeneration }) }),
        terminal: { result: built.record, authorization },
      }, descriptor, built.authorization);
      if (outcome.state === "refused" && outcome.refusal.reason === "lost")
        throw new RunTerminalAdmissionLostError(outcome, authorization.expectedVersion);
      requireLifecycleApplied(outcome);
    };
    if (accounting === undefined) settle();
    else if (deps.authority.withAuthorityTransaction !== undefined) deps.authority.withAuthorityTransaction(settle);
    else throw new Error("delegation-accounting-transaction-unavailable");
    await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
    return RunExecutionOutcomeSchema.parse({ state: "done", runId });
  };
  return settleSuccess;
}

function finishRun(walk: Walk) {
  const { deps, descriptor, clock, envelope, runId, nodes, getRun, input } = walk.context;
  const { assertAccounting, childResultEvidence, dryRunSteps } = walk.state;
  const { abortReason } = walk;
  const dependencyEvidenceFor = dependencies(walk), settleSuccess = success(walk);
  if (input.signal.aborted) throw abortReason(`run ${runId} was aborted before its terminal settlement`);
  assertAccounting();
  if (envelope.dryRun) {
    const support = workflowDryRunSupport(descriptor);
    if (support.state === "supported") {
      const steps = AnyRunPreviewStepSchema.array().parse(nodes.map(node => dryRunSteps.get(String(node.id))));
      return settleSuccess(getRun(), buildRunPreviewResult(descriptor, getRun(), {
        preview: steps, evidence: dependencyEvidenceFor(workflowPreviewDependencyIds(descriptor, steps), "dry-run preview"),
        clock, schemaReader: deps.authority.runLifecycle?.evidenceSchemaHash }));
    }
    if (envelope.parent === undefined || support.reason !== "no-transaction-node") throw new Error("dry-run preview has no supported preparation boundary");
  }
  const terminal = workflowTerminalResultExecution(descriptor);
  const current = getRun();
  return settleSuccess(current, buildRunResult(
    descriptor,
    current,
    [...dependencyEvidenceFor(terminal.dependsOn, "terminal"), ...[...childResultEvidence.values()].filter(entry => !terminal.dependsOn.includes(entry.nodeId))],
    { clock, schemaReader: deps.authority.runLifecycle?.evidenceSchemaHash },
  ));
}

async function executeTask(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "task" }>) {
  const { deps, descriptor, envelope, runId, getRun, transitionTo, runningLifecycle } = walk.context;
  const { scopeFor, dryRunSteps, previewOnly } = walk.state;
  const { failNode, executeTaskNode, recordConditionSkip } = walk;
  await transitionTo(runningLifecycle(node.id));
  const scope = scopeFor(node.dependsOn);
  if (node.when !== undefined) {
    const condition = evaluateNodeCondition(node.when, scope);
    if (!condition) {
      recordConditionSkip(node);
      return;
    }
  }
  if (envelope.dryRun && node.dryRun === "stop-before-publish") {
    try {
      node.uses.input.parse(node.bind(scope));
    } catch (error) {
      if (error instanceof WorkerLogChannelError) throw error;
      return await failNode(node, node.uses.id, wrapUnhandledTaskError(node.uses.id, error));
    }
    previewOnly.add(String(node.id));
    dryRunSteps.set(String(node.id), { nodeId: node.id, state: "publication-preview" });
    const notes = deps.taskNotes;
    if (notes !== undefined) {
      const run = getRun();
      deliverSettlementDiagnostic(() => notes.emitRunLog({ workflow: descriptor.id,
        address: { runId, attempt: envelope.attempt, traceId: envelope.traceId, spanPath: `${envelope.traceId}/${node.id}` },
        level: "step", message: "Dry run: this save was prepared and checked. Nothing was saved.",
      }, run), deps.log);
    }
    return;
  }
  const outcome = await executeTaskNode(node, scope);
  if (outcome !== undefined) return outcome;
}

async function executeBranch(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "branch" }>, entry: Entry) {
  const { transitionTo, runningLifecycle } = walk.context;
  const { outputs, scopeFor } = walk.state;
  const { failNode, branchExcluded, settleStep } = walk;
  await transitionTo(runningLifecycle(node.id));
  const scope = scopeFor(node.dependsOn);
  const selected = node.choose(scope);
  if (!Object.hasOwn(node.cases, selected)) {
    return await failNode(node, undefined, new Error(
      `branch "${node.id}" chose "${String(selected)}", which is not a declared case `
      + `(${Object.keys(node.cases).join(", ")})`,
    ));
  }
  if (entry.mode === "execute" && entry.selected !== undefined && entry.selected !== selected) {
    throw new RunContinuationRefusedError("run-gate-resume-branch-changed");
  }
  for (const [caseKey, targets] of Object.entries(node.cases)) {
    if (caseKey === selected) continue;
    for (const target of targets) branchExcluded.add(String(target));
  }
  outputs[String(node.id)] = JsonValueSchema.parse({ selected });
  settleStep(node, { outcome: "done" });
}

async function executeParallel(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "parallel" }>) {
  const { transitionTo, runningLifecycle } = walk.context;
  const { outputs } = walk.state;
  const { failNode, settleStep } = walk;
  await transitionTo(runningLifecycle(node.id));
  if (node.join !== "all") {
    return await failNode(node, undefined, new Error(
      `parallel "${node.id}" join "${node.join}" is not interpretable by this runtime; `
      + "the all-settled arm lands with its owning milestone (capability-unavailable)",
    ));
  }
  const branches: Record<string, readonly string[]> = {};
  for (const branch of node.branches) branches[branch.id] = branch.nodes;
  outputs[String(node.id)] = JsonValueSchema.parse({ join: node.join, branches });
  settleStep(node, { outcome: "done" });
}

function gateBindingError(nodeId: NodeId, error: unknown): Error {
  if (error instanceof WorkerLogChannelError) throw error;
  return error instanceof Error ? error : new Error(`gate "${nodeId}" source binding failed`, { cause: error });
}

async function parkGate(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "gate" }>, index: number) {
  const { deps, runId, nodes, instant, getRun, requireOriginalClaim, workerTransition, checkCancellation } = walk.context;
  const { canonicalInput, scopeFor } = walk.state;
  const { failNode } = walk;
  for (;;) {
    const current = getRun();
    requireOriginalClaim(current);
    checkCancellation(current);
    let sourceBinding: unknown;
    if (node.resolvedBy !== "operator") {
      if (deps.gateSources === undefined || canonicalInput === undefined) {
        return await failNode(node, undefined, new Error(
          `gate "${node.id}" is resolved by ${node.resolvedBy}, but its registered source runtime is unavailable`,
        ));
      }
      try {
        sourceBinding = deps.gateSources.bind(node, {
          run: current,
          canonicalInput,
          dependencyOutputs: scopeFor(node.dependsOn).outputs,
          parkedVersion: current.version + 1,
        });
      } catch (error) {
        return await failNode(node, undefined, gateBindingError(node.id, error));
      }
    }
    const resumeAt = nodes[index + 1]?.id ?? node.id;
    const outcome = workerTransition(current, RunLifecycleSchema.parse({
      state: "parked-gate",
      gateId: GateIdSchema.parse(String(node.id)),
      parkedAt: instant(),
      resumeAt,
      ...(sourceBinding === undefined ? {} : { sourceBinding }),
    }));
    if (outcome.state === "refused" && outcome.refusal.reason === "lost" && getRun().version > current.version) continue;
    requireLifecycleApplied(outcome);
    await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
    return RunExecutionOutcomeSchema.parse({ state: "parked-gate", runId, gateId: String(node.id) });
  }
}

async function executeGate(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "gate" }>, index: number) {
  const { deps, envelope, transitionTo, runningLifecycle } = walk.context;
  const { scopeFor } = walk.state;
  const { failNode, recordConditionSkip } = walk;
  if (node.resolvedBy === "operator" && node.when !== undefined
    && !evaluateNodeCondition(node.when, scopeFor(node.dependsOn))) {
    if (readContinuationGate(deps.authority.authority, envelope, String(node.id)) !== undefined) {
      return await failNode(node, undefined, new Error(`inapplicable gate "${node.id}" carries a stored operator result; evidence changed`));
    }
    recordConditionSkip(node);
    return;
  }
  await transitionTo(runningLifecycle(node.id));
  await deps.sessions.closeAll("parked");
  return parkGate(walk, node, index);
}

function executeNode(walk: Walk, node: RuntimeFlowNode, entry: Entry, index: number) {
  switch (node.kind) {
    case "task": return executeTask(walk, node);
    case "branch": return executeBranch(walk, node, entry);
    case "parallel": return executeParallel(walk, node);
    case "gate": return executeGate(walk, node, index);
    case "transaction": return executeTransaction(walk, node);
    case "child-run": return executeChild(walk, node, entry);
  }
}

export async function walkRunPlan(
  context: RunExecutionContext,
  state: RunExecutionState,
  preparedPlan: RunExecutionPlan,
): Promise<RunExecutionOutcome> {
  const walk = createWalk(context, state, preparedPlan);
  const { nodes, pauseAtBoundary, envelope, checkCancellation, input, runId } = context;
  const { dryRunSteps } = state;
  const { plan } = preparedPlan;
  const { abortReason } = walk;
  for (const [index, node] of nodes.entries()) {
    pauseAtBoundary();
    if (envelope.dryRun) dryRunSteps.set(String(node.id), { nodeId: node.id, state: "exercised" });
    checkCancellation();
    if (input.signal.aborted) throw abortReason(`run ${runId} execution was aborted`);
    const entry = plan.get(String(node.id));
    if (entry === undefined) throw new Error(`node "${node.id}" has no execution plan entry`);
    const planned = plannedStep(walk, node, entry);
    if (planned === undefined) continue;
    const outcome = await (planned === "execute" ? executeNode(walk, node, entry, index) : planned);
    if (outcome !== undefined) return outcome;
  }
  return finishRun(walk);
}
