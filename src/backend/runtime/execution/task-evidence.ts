import { readContinuationGate } from "../../storage/sqlite/run-continuation.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import type { TaskLogger } from "../../../workflow-kit/task.js";
import { TaskError } from "../../../workflow-kit/errors.js";
import { ReadRetentionRow } from "../../../models/workflows/i9-check/read-retention-row.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { observationLeafPaths, resolveObservationOrigin } from "../../../models/events/data-observation-origin.js";
import type { AnyReadTaskContract } from "../../../models/task/task-contract.js";
import type { GateResultRecord } from "../../../models/workflow/gates.js";
import type { NodeId } from "../../../rules/identity/ids.js";
import { RunResultRecordSchema, type RunResultRecord } from "../../../models/run/result.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { RunCheckpointRecordSchema, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import type { FailureEvidenceCause } from "./run-failure.js";
import { redactObservedDataPoints } from "../../logs/observed-data.js";
import { createTaskProvenanceCollector } from "../../runs/provenance/task-provenance.js";
import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import type { RunExecutionContext, RunExecutionState, TaskRuntimeNode } from "./run-execution-contract.js";
import type { RunExecutionPlan } from "./run-execution-plan.js";
import { RunAbandonedError, type RunExecutionOutcome } from "./run-execution-outcome.js";

export type TaskEnvironment = {
  context: RunExecutionContext;
  state: RunExecutionState;
  preparedPlan: RunExecutionPlan;
  failNode: (node: RuntimeFlowNode, taskId: string | undefined, error: unknown, secondaryCauses?: readonly FailureEvidenceCause[]) => Promise<RunExecutionOutcome>;
  abortReason: (fallback: string) => RunAbandonedError
};

function childUpstreamEvidenceFor(env: TaskEnvironment, nodeId: NodeId) {
  const { deps } = env.context;
  const { childResultEvidence } = env.state;
  const child = childResultEvidence.get(String(nodeId));
  if (child === undefined) return undefined;
  const results: RunResultRecord[] = [];
  const checkpoints: RunCheckpointRecord[] = [];
  const visited = new Set<string>();
  const visit = (record: RunResultRecord, depth = 0): void => {
    if (depth > 16 || visited.has(record.runId) || visited.size >= 256) throw new Error("child-upstream-cycle-or-depth");
    visited.add(record.runId); results.push(record);
    for (const dependency of record.dependencies) inspect(record, dependency, depth);
  };
  const inspect = (record: RunResultRecord, dependency: RunResultRecord["dependencies"][number], depth: number) => {
    if (dependency.state === "resolved") {
      const address = dependency.checkpoint;
      const checkpoint = deps.authority.authority.runCheckpoints.get({ workflowId: address.workflowId,
        itemId: address.itemId, nodeId: dependency.nodeId, attempt: address.attempt, claimGeneration: address.claimGeneration });
      if (checkpoint === undefined || checkpoints.length >= 256) throw new Error("child-upstream-checkpoint-unavailable-or-limit");
      if (!checkpoints.some(retained => canonicalJsonStringify(retained) === canonicalJsonStringify(checkpoint))) checkpoints.push(checkpoint);
    }
    else if (dependency.state === "child-resolved") visit(descendant(record, dependency), depth + 1);
    else if (dependency.state === "delegation-resolved") {
      for (const member of dependency.members) {
        const nested = deps.authority.authority.runResults.get(member.runId);
        const nestedRun = deps.authority.authority.runs.get(member.runId);
        if (nested === undefined || nestedRun?.lifecycle.state !== "terminal" || nestedRun.envelope.parent?.runId !== record.runId
          || nestedRun.envelope.parent.edgeId !== dependency.edgeId || nested.resultDigest !== member.resultDigest) throw new Error("child-upstream-canonical-descendant-mismatch");
        visit(RunResultRecordSchema.parse(nested), depth + 1);
      }
    }
  };
  const descendant = (record: RunResultRecord, dependency: Extract<RunResultRecord["dependencies"][number], { state: "child-resolved" }>) => {
    const nested = deps.authority.authority.runResults.get(dependency.child.runId);
    const nestedRun = deps.authority.authority.runs.get(dependency.child.runId);
    if (nested === undefined || nestedRun?.lifecycle.state !== "terminal" || nestedRun.envelope.parent?.runId !== record.runId
      || nestedRun.envelope.parent.edgeId !== dependency.edgeId || nested.resultDigest !== dependency.child.resultDigest
      || nested.dependencyDigest !== dependency.child.dependencyDigest || nested.contractFingerprint !== dependency.child.contractFingerprint
      || nested.resultSchemaHash !== dependency.child.resultSchemaHash) throw new Error("child-upstream-canonical-descendant-mismatch");
    return RunResultRecordSchema.parse(nested);
  };
  for (const member of child.children) visit(member.result);
  return { evidence: child, results, checkpoints };
}

function upstream(env: TaskEnvironment, node: TaskRuntimeNode, contract: AnyReadTaskContract, conditionIds: Set<string>) {
  const { deps, envelope, nodes } = env.context;
  const { checkpointRecords, childResultEvidence, skippedReasons } = env.state;
  const gateResultFor = (nodeId: string): GateResultRecord | undefined => {
    const gateNode = nodes.find((candidate) => String(candidate.id) === nodeId);
    if (gateNode?.kind !== "gate") return undefined;
    return readContinuationGate(deps.authority.authority, envelope, nodeId);
  };
  return {
    conditionEvidence: {
      checkpoints: [...conditionIds].flatMap(id => { const checkpoint = checkpointRecords.get(id); return checkpoint === undefined ? [] : [checkpoint]; }),
      gateResults: [...conditionIds].flatMap(id => { const gate = gateResultFor(id); return gate === undefined ? [] : [gate]; }),
      skippedTasks: [...conditionIds].filter(id => skippedReasons.get(id) === "condition-false" && nodes.some(node => String(node.id) === id && node.kind === "task")),
      skippedGates: [...conditionIds].filter(id => skippedReasons.get(id) === "condition-false" && nodes.some(node => String(node.id) === id && node.kind === "gate")),
    },
    children: node.dependsOn.flatMap((dependency) => {
      const child = childUpstreamEvidenceFor(env, dependency);
      return child === undefined ? [] : [child];
    }),
    checkpoints: node.dependsOn.flatMap((dependency) => {
      if (childResultEvidence.has(String(dependency))) return [];
      const record = checkpointRecords.get(String(dependency));
      if (record !== undefined) return [record];
      if (skippedReasons.get(String(dependency)) === "condition-false"
        && nodes.some((candidate) => candidate.id === dependency && (candidate.kind === "gate" || candidate.kind === "task"))) return [];
      if (gateResultFor(String(dependency)) !== undefined) return [];
      throw new Error(
        `task ${contract.id} declared dependency "${dependency}" has no checkpoint record to hand `
        + "to the provenance collector",
      );
    }),
    skippedTasks: node.dependsOn.filter((dependency) =>
      skippedReasons.get(String(dependency)) === "condition-false"
      && nodes.some((candidate) => candidate.id === dependency && candidate.kind === "task")),
    skippedGates: node.dependsOn.filter((dependency) =>
      skippedReasons.get(String(dependency)) === "condition-false"
      && nodes.some((candidate) => candidate.id === dependency && candidate.kind === "gate")),
    gateResults: node.dependsOn.flatMap((dependency) => {
      if (skippedReasons.get(String(dependency)) === "condition-false") return [];
      const stored = gateResultFor(String(dependency));
      return stored === undefined ? [] : [stored];
    }),
  };
}

export function taskCollector(env: TaskEnvironment, node: TaskRuntimeNode, contract: AnyReadTaskContract, spanPath: string) {
  const { deps, initial, descriptor, clock, envelope, runId, nodes, getRun, runSpanIdentity, emit } = env.context;
  const { canonicalInput, skippedReasons } = env.state;
  const { continuationAuthority } = env.preparedPlan;
  const conditionIds = new Set<string>();
  const gatherCondition = (id: string): void => {
    const skipped = nodes.find(candidate => String(candidate.id) === id);
    if ((skipped?.kind !== "task" && !(skipped?.kind === "gate" && skipped.resolvedBy === "operator")) || skipped.when === undefined || skipped.when.of.from !== "node") return;
    const source = String(skipped.when.of.nodeId);
    if (!node.dependsOn.some(dependency => String(dependency) === source)) conditionIds.add(source);
    if (skippedReasons.get(source) === "condition-false") gatherCondition(source);
  };
  for (const dependency of node.dependsOn) if (skippedReasons.get(String(dependency)) === "condition-false") gatherCondition(String(dependency));
  return createTaskProvenanceCollector({
    descriptor,
    schemaReader: deps.authority.runLifecycle?.evidenceSchemaHash,
    ...(continuationAuthority === undefined ? {} : { continuation: continuationAuthority }),
    canonicalInput, references: runWorkbookReferenceTypeIds(getRun().input.workbookReferences),
    execution: {
      runId,
      traceId: envelope.traceId,
      attempt: envelope.attempt,
      workflowId: descriptor.id,
      nodeId: String(node.id),
      taskId: contract.id,
    },
    upstreamEvidence: upstream(env, node, contract, conditionIds),
    clock,

      onRecord: ({ recordedAt, points }) => {
        emit({
          t: "data.observed",
          ts: recordedAt,
          ...runSpanIdentity,
          spanPath,
          parentSpanPath: runSpanIdentity.spanPath,
          nodeId: String(node.id),
          taskId: contract.id,
          observedAt: recordedAt,
          points: redactObservedDataPoints(contract.id, points, { runInput: initial.input, spanPath }),
        });
      },
      observationSpanPath: spanPath,
    });
}

export function taskLogFor(env: TaskEnvironment, spanPath: string) {
  const { deps, descriptor, envelope, runId, getRun } = env.context;
  const taskLog = (level: "step" | "debug" | "warn", message: string,
    fields?: Parameters<TaskLogger["info"]>[1]): void => {
    const sink = deps.taskNotes;
    if (sink === undefined) return;
    const address = { runId, attempt: envelope.attempt, traceId: envelope.traceId, spanPath };
    sink.emitRunLog({
      workflow: descriptor.id,
      address,
      level,
      message,
      fields,
    }, getRun());
  };
  const taskLogger: TaskLogger = {
    debug: (message, fields) => {
      deps.log.debug(message, fields);
      taskLog("debug", message, fields);
    },
    info: (message, fields) => {
      deps.log.info(message, fields);
      taskLog("step", message, fields);
    },
    warn: (message, fields) => {
      deps.log.warn(message, fields);
      taskLog("warn", message, fields);
    },
  };
  return taskLogger;
}

export function taskCheckpoint(env: TaskEnvironment, details: { node: TaskRuntimeNode; contract: AnyReadTaskContract; spanPath: string; collector: ReturnType<typeof taskCollector> }, raw: unknown) {
  const { initial, claim, descriptor, envelope, runId, instant } = env.context;
  const { node, contract, spanPath, collector } = details;
  const provenance = collector.finalizeRead(raw);
  const parsedOutput: unknown = contract.id === ReadRetentionRow.id ? checkedRetentionRow(raw) : contract.output.parse(raw);
  return RunCheckpointRecordSchema.parse({
    workflowId: descriptor.id,
    itemId: envelope.itemId,
    nodeId: String(node.id),
    attempt: envelope.attempt,

    claimGeneration: claim.claimGeneration,
    runId,
    output: {
      schemaHash: deriveSchemaHash(contract.output, "output"),
      value: JsonValueSchema.parse(parsedOutput),
      ...(retainedRunProtectedBindings(initial).length === 0 ? {} : { protectedBindings: retainedRunProtectedBindings(initial) }),
    },
    descriptorVersion: descriptor.version,
    contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: taskImplFingerprint(contract),
    provenance: provenance.provenance,
    observationOrigins: provenance.points.flatMap(point => observationLeafPaths(point.value).map(path => ({
      path: [...point.field.split("."), ...path], origin: resolveObservationOrigin({ ...point.execution, spanPath }, point, path),
    }))),
    writtenAt: instant(),
  });
}

function checkedRetentionRow(raw: unknown) {
  const output = ReadRetentionRow.output.parse(raw);
  if (output.identity.status !== "found" && output.row.action !== "") {
    throw new TaskError(ReadRetentionRow.id, "I9_CHECK_DATA_INVALID", ERROR_CATALOG.I9_CHECK_DATA_INVALID.text);
  }
  return output;
}
