import { flushSettlementDiagnostics } from "./settlement-diagnostics.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import { RunContinuationRefusedError, readContinuationGate } from "../../storage/sqlite/run-continuation.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { TaskError } from "../../../workflow-kit/errors.js";
import { JsonValueSchema, canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { auditCheckpointFreshness, RunCheckpointRecordSchema, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { applyCheckpointPatches } from "../checkpoints/checkpoint-patch.js";
import type { RuntimeFlowNode, RuntimeScope } from "../../../models/workflow/graph.js";
import { evaluateNodeCondition } from "../../../models/workflow/node-condition.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { jsonLeafPaths } from "../../runs/provenance/task-provenance.js";
import { buildEntryValidationFailureRecord } from "./run-failure.js";
import { terminalGateDependencyRecord } from "../../../models/run/result.js";
import type { RunExecutionContext } from "./run-execution-contract.js";
import type { Walk, Entry } from "./run-walk-state.js";

function verifyReplay(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "task" }>, entry: Extract<Entry, { mode: "replay" }>, scope: RuntimeScope) {
  const { descriptor, clock, envelope, runId, nodes, boundInputIdentity } = walk.context;
  const { skippedReasons } = walk.state;
  const { plan, boundAt, sourceScopeFor, startAt, retainedTransaction } = walk.preparedPlan;
  if (node.dependsOn.some(dependency => !Object.hasOwn(scope.outputs, String(dependency)) && !skippedReasons.has(String(dependency)))) {
    throw new RunContinuationRefusedError("run-continuation-task-context-unavailable");
  }
  if (envelope.continuation !== undefined
    && boundInputIdentity(node.uses.input.parse(node.bind(sourceScopeFor(entry.record.runId, node.dependsOn, boundAt(entry.record)))))
      !== boundInputIdentity(node.uses.input.parse(node.bind(scope)))) {
    throw new RunContinuationRefusedError("run-continuation-task-input-mismatch");
  }
  const freshness = auditCheckpointFreshness({ workflowId: descriptor.id, runId, startAt: startAt ?? node.id, nodes,
    replayed: [{ nodeId: node.id, taskId: node.uses.id, freshness: node.uses.freshness, provenance: entry.record.provenance }],
    scheduled: nodes.filter(candidate => plan.get(String(candidate.id))?.mode === "execute" && !retainedTransaction(candidate)).map(candidate => candidate.id),
    now: clock.now(), attempt: envelope.attempt, ...(envelope.freshnessOverride === undefined ? {} : { overrides: envelope.freshnessOverride }) });
  return freshness;
}

function rethrowWorkerLogError(error: unknown): void {
  if (error instanceof WorkerLogChannelError) throw error;
}

async function replayCheckpoint(walk: Walk, node: RuntimeFlowNode, entry: Extract<Entry, { mode: "replay" }>) {
  const { deps, claim, envelope, runId, instant, getRun, transitionTo, runningLifecycle, terminalizeAsFailure } = walk.context;
  const { outputs, checkpointRecords, scopeFor } = walk.state;
  const { failNode, resumePendingProjections, excludedByBranch, recordBranchSkip, recordCheckpointReplay, recordConditionSkip } = walk;
  if (entry.deferred) {
    if (node.kind !== "task") throw new RunContinuationRefusedError("run-continuation-deferred-task-required");
    if (excludedByBranch(node)) {
      recordBranchSkip(node);
      return;
    }
    const scope = scopeFor(node.dependsOn);
    if (node.when !== undefined && !evaluateNodeCondition(node.when, scope)) {
      recordConditionSkip(node);
      return;
    }
    const freshness = verifyReplay(walk, node, entry, scope);
    if (freshness.length > 0) {
      await transitionTo(runningLifecycle(node.id));
      return await failNode(node, node.uses.id, new TaskError(node.uses.id, "RESUME_VALIDATION_FAILED", freshness.join("\n")));
    }
    if (entry.patches !== undefined) {
      let patched: ReturnType<typeof applyCheckpointPatches>;
      try {
        patched = applyCheckpointPatches({ replayed: entry.record, patches: entry.patches, outputSchema: node.uses.output,
          attempt: envelope.attempt, claimGeneration: claim.claimGeneration, runId, writtenAt: instant() });
      } catch (error) {
        rethrowWorkerLogError(error);
        return await terminalizeAsFailure(buildEntryValidationFailureRecord({ run: getRun(), failureId: deps.ids.uuid(),
          problems: [`injected correction for node "${node.id}" was refused: ${error instanceof Error ? error.message : String(error)}`], occurredAt: instant() }));
      }
      deps.authority.authority.runCheckpoints.insert(patched.record);
      await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
      entry = { mode: "replay", record: patched.record };
    }
    outputs[String(node.id)] = entry.record.output.value;
    checkpointRecords.set(String(node.id), entry.record);
  }
  recordCheckpointReplay(String(node.id), entry.record);
  if (node.kind === "task" && !walk.preparedPlan.recheckCheckpoints?.has(node.id)) {
    const owed = await resumePendingProjections(node, entry.record);
    if (owed !== undefined) return owed;
  }
}

function replayGate(walk: Walk, node: RuntimeFlowNode, entry: Extract<Entry, { mode: "replay-gate" }>) {
  const { deps, envelope } = walk.context;
  const { outputs, scopeFor, gateResultEvidence } = walk.state;
  if (node.kind !== "gate") throw new Error(`node "${node.id}" is not a gate but planned a gate replay`);
  const stored = readContinuationGate(deps.authority.authority, envelope, String(node.id));
  if (stored === undefined) throw new Error(`gate "${node.id}" stored result disappeared mid-execution`);
  if (canonicalJsonStringify(stored) !== canonicalJsonStringify(entry.record)
    || node.resolvedBy === "operator" && node.when !== undefined && !evaluateNodeCondition(node.when, scopeFor(node.dependsOn))) {
    throw new RunContinuationRefusedError("run-gate-resume-result-changed");
  }
  terminalGateDependencyRecord(node.id, stored);
  const expectedHash = deriveSchemaHash(node.result, "output");
  if ((deps.authority.runLifecycle?.evidenceSchemaHash({ kind: "gate-result", id: canonicalJsonStringify([stored.runId,
    stored.gateId]) }, stored, stored.result.schemaHash, expectedHash) ?? stored.result.schemaHash) !== expectedHash) {
    throw new Error(
      `gate "${node.id}" stored result is bound to schema ${stored.result.schemaHash}, `
      + `and this descriptor's gate schema is ${expectedHash}`,
    );
  }
  outputs[String(node.id)] = JsonValueSchema.parse(node.result.parse(stored.result.value));
  gateResultEvidence.set(String(node.id), { state: "gate-resolved", nodeId: node.id, gate: stored });
}

async function assertTask(walk: Walk, node: RuntimeFlowNode, entry: Extract<Entry, { mode: "asserted" }>) {
  const { envelope, omissionPlan, instant, transitionTo, runningLifecycle } = walk.context;
  const { scopeFor, dryRunSteps } = walk.state;
  const { failNode, projectionsFor } = walk;
  if (envelope.dryRun) dryRunSteps.set(String(node.id), { nodeId: node.id, state: "not-run", reason: "operator-asserted" });

  const assertion = omissionPlan.asserted.get(String(node.id));
  if (assertion === undefined || node.kind !== "task") {
    throw new Error(`node "${node.id}" was planned as asserted but the omission plan does not assert a task there`);
  }
  await transitionTo(runningLifecycle(node.id));
  if (entry.replay !== undefined) return replayAssertion(walk, node, entry.replay);
  const scope = scopeFor(node.dependsOn);
  const assertedAt = instant();
  let produced: unknown;
  try {
    produced = assertion.produce({ facts: assertion.facts, scope, assertedAt });
  } catch (error) {
    rethrowWorkerLogError(error);
    return await failNode(node, node.uses.id, error);
  }
  const parsed = node.uses.output.safeParse(produced);
  if (!parsed.success) {
    return await failNode(node, node.uses.id, new Error(
      `step "${assertion.step}" producer for node "${node.id}" returned a value the node's output schema refuses at: `
      + [...new Set(parsed.error.issues.map((issue) => issue.path.map(String).join(".") || "(root)"))].join(", "),
    ));
  }
  const value = JsonValueSchema.parse(parsed.data);
  if (projectionsFor(String(node.id)).length > 0) {
    return await failNode(node, node.uses.id, new Error(
      `node "${node.id}" declares artifact projections and cannot be asserted; an assertion projects nothing`,
    ));
  }
  return storeAssertion(walk, node, { value, step: assertion.step, assertedAt });
}

function replayAssertion(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "task" }>, replayed: RunCheckpointRecord) {
  const { initial, labelOf } = walk.context;
  const { outputs, checkpointRecords, assertedRecords } = walk.state;
  const { settleStep, recordCheckpointReplay } = walk;
  recordCheckpointReplay(String(node.id), replayed);
  if (replayed.assertion === undefined) throw new Error(`node "${node.id}" planned an assertion replay over an unmarked row`);
  outputs[String(node.id)] = replayed.output.value;
  checkpointRecords.set(String(node.id), replayed);
  assertedRecords.set(String(node.id), Object.freeze({
    step: replayed.assertion.step,
    assertedAt: replayed.assertion.assertedAt,
    output: Object.freeze({ ...replayed.output,
      ...(retainedRunProtectedBindings(initial).length === 0 ? {} : { protectedBindings: retainedRunProtectedBindings(initial) }) }),
  }));
  settleStep(node, { outcome: "skipped", notRunReason: "operator-asserted" }, undefined, { name: labelOf(node) });
}

async function storeAssertion(walk: Walk, node: Extract<RuntimeFlowNode, { kind: "task" }>, produced: { value: JsonValue; step: string; assertedAt: ReturnType<RunExecutionContext["instant"]> }) {
  const { deps, initial, claim, descriptor, envelope, runId, instant, labelOf } = walk.context;
  const { outputs, checkpointRecords, assertedRecords } = walk.state;
  const { settleStep } = walk;
  const { value, assertedAt } = produced;
  const outputSchemaHash = deriveSchemaHash(node.uses.output, "output");
  const assertedRecord = RunCheckpointRecordSchema.parse({
    workflowId: descriptor.id,
    itemId: envelope.itemId,
    nodeId: String(node.id),
    attempt: envelope.attempt,
    claimGeneration: claim.claimGeneration,
    runId,
    output: { schemaHash: outputSchemaHash, value,
      ...(retainedRunProtectedBindings(initial).length === 0 ? {} : { protectedBindings: retainedRunProtectedBindings(initial) }) },
    descriptorVersion: descriptor.version,
    contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: taskImplFingerprint(node.uses),
    provenance: jsonLeafPaths(value).map((path) => ({
      path, source: "operator", observedAt: assertedAt, originalObservedAt: assertedAt,
    })),
    writtenAt: instant(),
    assertion: { step: produced.step, assertedAt },
  });
  settleStep(node, { outcome: "skipped", notRunReason: "operator-asserted" }, undefined, { name: labelOf(node), checkpoint: assertedRecord });
  await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
  checkpointRecords.set(String(node.id), assertedRecord);
  outputs[String(node.id)] = value;
  assertedRecords.set(String(node.id), Object.freeze({
    step: produced.step,
    assertedAt,
    output: Object.freeze({ schemaHash: outputSchemaHash, value,
      ...(retainedRunProtectedBindings(initial).length === 0 ? {} : { protectedBindings: retainedRunProtectedBindings(initial) }) }),
  }));
}

function skipNode(walk: Walk, node: RuntimeFlowNode, entry: Entry) {
  const { envelope, omissionPlan, labelOf } = walk.context;
  const { skippedReasons, dryRunSteps } = walk.state;
  const { excludedByBranch, recordBranchSkip, settleStep } = walk;
  if (excludedByBranch(node)) {
    recordBranchSkip(node);
    return true;
  }
  if (entry.mode === "omitted" || entry.mode === "manual") {
    const reason = omissionPlan.stopped.has(String(node.id)) ? "required-evidence-unavailable" : "step-omitted";
    skippedReasons.set(String(node.id), reason);
    if (envelope.dryRun) dryRunSteps.set(String(node.id), { nodeId: node.id, state: "not-run", reason: "step-omitted" });
    settleStep(node, { outcome: "skipped", notRunReason: reason }, undefined,
      { name: node.kind === "task" ? labelOf(node) : node.kind === "transaction" ? (node.label ?? node.commit.uses.title) : String(node.id) });
    return true;
  }
  return false;
}

function requireSameCondition(walk: Walk, node: RuntimeFlowNode, entry: Entry) {
  const { refresh, startIndex } = walk.preparedPlan;
  if (!refresh || startIndex === undefined || walk.context.nodes.indexOf(node) >= startIndex) return;
  if (node.kind !== "task" && (node.kind !== "gate" || node.resolvedBy !== "operator") || node.when === undefined) return;
  if (!["execute", "replay", "replay-gate", "skipped-condition"].includes(entry.mode)) return;
  if (evaluateNodeCondition(node.when, walk.state.scopeFor(node.dependsOn)) === (entry.mode === "skipped-condition")) {
    throw new RunContinuationRefusedError("recheck-condition-changed");
  }
}

export function plannedStep(walk: Walk, node: RuntimeFlowNode, entry: Entry) {
  requireSameCondition(walk, node, entry);
  const { envelope } = walk.context;
  const { skippedReasons, dryRunSteps, previewOnly } = walk.state;
  const { startIndex } = walk.preparedPlan;
  const { markUnavailable, excludedByBranch, recordConditionSkip } = walk;
  if (entry.mode === "skipped-branch") {
    if (!excludedByBranch(node)) throw new RunContinuationRefusedError("run-gate-resume-branch-changed");
    skippedReasons.set(String(node.id), "branch-not-selected");
    return;
  }
  if (entry.mode === "replay") return replayCheckpoint(walk, node, entry);
  if (entry.mode === "skipped-condition") {
    if (startIndex !== undefined && envelope.continuation === undefined) {
      skippedReasons.set(String(node.id), "condition-false");
      if (envelope.dryRun) dryRunSteps.set(String(node.id), { nodeId: node.id, state: "not-run", reason: "condition-false" });
    } else recordConditionSkip(node);
    return;
  }
  if (entry.mode === "replay-gate") {
    replayGate(walk, node, entry);
    return;
  }
  if (skipNode(walk, node, entry)) return;
  if (entry.mode === "asserted") return assertTask(walk, node, entry);
  if (envelope.dryRun && node.kind !== "transaction" && node.dependsOn.some(id => previewOnly.has(String(id)))) {
    markUnavailable(node);
    return;
  }
  return "execute" as const;
}
