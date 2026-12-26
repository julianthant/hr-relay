import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { GateResultRecord } from "../../../models/workflow/gates.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { checkpointRecordKey } from "../../../models/workflow/checkpoint.js";
import type { RunRecord } from "../../../models/run/record.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { retainedRunProtectedBindings, valueFreeProtectedData } from "../../../models/write-safety/protected-input.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { projectTransactionOutcome } from "../../../models/workflow/graph.js";
import { orderOnlyOmission, type StepOmissions } from "../../../models/workflow/step-omission.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { RerunPlanSchema, RepeatWarningSchema, repeatEvidenceDigest, type RerunPlan, type RerunSource, type RepeatWarning } from "../../../models/run/rerun.js";
import type { PlannedRun } from "../../../models/run/start-plan.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { projectStartSteps } from "./step-selection.js";
import { isInterruptedRerunSource, planInterruptedRerun } from "./recovery-plan.js";
import { RunContinuationSchema } from "../../../models/run/continuation.js";
import { RerunRefusedError } from "./rerun-source.js";
import { isRetiredRunInput, boundNaturalKey, recordedGateSkipLookup, rerunDelegationOutput, matchesKey, validateRerunWriteProof, validateRerunTransactionEvidence, rerunEvidenceReader } from "./rerun-evidence.js";
import { assertStandaloneOcrRerunPlan, isCompletedStandaloneOcr, type VerifyOcrRerunPdf } from "./standalone-ocr-rerun.js";

export { RerunRefusedError } from "./rerun-source.js";

function field(value: unknown, path: string): JsonValue {
  let current: unknown = value;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, part)) {
      throw new RerunRefusedError("invalid-value", "copied-value coordinates do not resolve");
    }
    current = Reflect.get(current, part);
  }
  return JsonValueSchema.parse(current);
}

type CompletedOcrOptions = { dryRun: boolean; verify: VerifyOcrRerunPdf | undefined };

type WarningRequest = {
  repositories: AuthorityRepositories; descriptor: AnyWorkflowDescriptor; source: RerunSource;
  entry?: PlannedRun; acknowledgment?: string; stepOmissions?: StepOmissions; plannedLength?: number; schemaReader?: EvidenceSchemaReader;
  ocr?: CompletedOcrOptions | undefined;
};
type WarningSource = WarningRequest & { run: RunRecord; older: boolean };

export function buildRerunPlan(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor, source: RerunSource,
  { planned, acknowledgment, stepOmissions, schemaReader, ocr }: { planned: readonly PlannedRun[],
    acknowledgment?: string, stepOmissions?: StepOmissions, schemaReader?: EvidenceSchemaReader,
    ocr?: CompletedOcrOptions }): RerunPlan {
  return buildWarnings({ repositories, descriptor, source, entry: planned[0], acknowledgment, stepOmissions, ocr,
    plannedLength: planned.length, schemaReader: rerunEvidenceReader(schemaReader) });
}

function validateCompletedOcr({ run, repositories, descriptor, entry, ocr, source, stepOmissions }: WarningSource) {
  if (entry === undefined || !isCompletedStandaloneOcr(descriptor, run)) return;
  if (ocr === undefined || source.failureCorrection !== undefined || source.gateCorrection !== undefined
    || (source.copiedFrom?.length ?? 0) > 0 || stepOmissions !== undefined)
    throw new RerunRefusedError("invalid-value", "Completed Standalone OCR requires one new review attempt.");
  assertStandaloneOcrRerunPlan(repositories, run, descriptor, { entry, ...ocr });
}

export function previewRerunWarnings(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor,
  source: RerunSource, schemaReader?: EvidenceSchemaReader): RerunPlan {
  return buildWarnings({ repositories, descriptor, source, schemaReader: rerunEvidenceReader(schemaReader) });
}

function warningSource(request: WarningRequest): WarningSource {
  const { repositories, descriptor, source } = request;
  if (repositories.deletedRuns.get(source.runId) !== undefined) throw new RerunRefusedError("target-deleted", "Rerun source was deleted");
  const run = repositories.runs.get(source.runId);
  if (run === undefined) throw new RerunRefusedError("target-not-found", "Rerun source does not exist");
  if (run.version !== source.expectedVersion) throw new RerunRefusedError("source-stale", "Rerun source revision changed; replan");
  if (run.envelope.workflow !== descriptor.id) throw new RerunRefusedError("schema-mismatch", "Rerun source workflow changed");
  const older = run.envelope.contractFingerprint !== descriptor.contractFingerprint || run.envelope.descriptorVersion !== descriptor.version;
  const context = { ...request, run, older };
  validateEligibility(context);
  return context;
}

function validateSourceState({ repositories, descriptor, source, run }: WarningSource) {
  if (run.lifecycle.state !== "terminal" || !["done", "failed", "interrupted", "cancelled"].includes(run.lifecycle.outcome)) {
    throw new RerunRefusedError("invalid-state", "Rerun requires a finished source. Active runs with uncertain writes must wait.");
  }
  const freshStart = run.lifecycle.outcome !== "done" && source.failureCorrection === undefined && source.gateCorrection === undefined;
  if (repositories.writeIntents.listAttemptingByItem({ workflowId: descriptor.id, itemId: run.envelope.itemId }).length > 0
    || (!freshStart && repositories.writeIntents.listByRun(source.runId).some(intent => intent.status === "parked"))) {
    throw new RerunRefusedError("invalid-state", "An unresolved save prevents this start.");
  }
}

function validateEligibility(context: WarningSource) {
  validateSourceState(context);
  const { repositories, descriptor, source, run, older } = context;
  if (older && repositories.writeIntents.listByRun(source.runId).some(intent => intent.status === "committed"
    && !descriptorRuntimeNodes(descriptor).some(node => node.kind === "transaction" && node.commit.uses.id === intent.taskId
      && intent.bindingProof.afterPrepareSpanPath === `${run.envelope.traceId}/${node.id}/prepare`))) {
    throw new RerunRefusedError("schema-mismatch", "Previous transaction warning evidence is incompatible");
  }
}

function checkInterruptedInput({ source, entry, stepOmissions, run }: WarningSource) {
  const changed = (entry: PlannedRun) => entry.itemId !== run.envelope.itemId
    || canonicalJsonStringify(entry.rawInput) !== canonicalJsonStringify(run.input.raw)
    || canonicalJsonStringify(entry.input) !== canonicalJsonStringify({ ...run.input.parsed, schemaHash: entry.input.schemaHash })
    || canonicalJsonStringify(entry.workbookReferences ?? []) !== canonicalJsonStringify(run.input.workbookReferences ?? [])
    || canonicalJsonStringify(stepOmissions ?? []) !== canonicalJsonStringify(run.envelope.stepOmissions ?? []);
  if (source.failureCorrection !== undefined || (source.copiedFrom?.length ?? 0) > 0
    || (entry !== undefined && changed(entry))) {
    throw new RerunRefusedError("invalid-value", "Interrupted rerun requires the original run input and workbook references.");
  }
}

function interruptedContinuation(context: WarningSource) {
  const { repositories, descriptor, run, source: { selectedStepKeys: selectedKeys }, schemaReader } = context;
  checkInterruptedInput(context);
  const retained = planInterruptedRerun(repositories, descriptor, run, schemaReader);
  const retainedKeys = new Set(retained.retainedSteps.map(step => step.key));
  if (descriptor.timeline.some(step => !retainedKeys.has(step.key) && !selectedKeys.includes(step.key))) {
    throw new RerunRefusedError("invalid-value", "Keep unfinished steps selected to continue this run.");
  }
  if (retained.retainedSteps.some(step => !step.repeatable && selectedKeys.includes(step.key))) {
    throw new RerunRefusedError("invalid-value", "Interrupted rerun keeps completed delegated results.");
  }
  const repeat = new Set(retained.retainedSteps.filter(step => selectedKeys.includes(step.key)).map(step => step.key));
  const nodes = new Set(descriptor.timeline.filter(step => repeat.has(step.key)).flatMap(step => step.nodes.map(node => String(node.id))));
  return RunContinuationSchema.parse({ ...retained.continuation,
    checkpoints: retained.continuation.checkpoints.filter(row => !nodes.has(row.nodeId)),
    gates: retained.continuation.gates.filter(row => !nodes.has(row.nodeId)) });
}

function selectedContinuation(context: WarningSource) {
  const { repositories, descriptor, source, run, plannedLength } = context;
  const selectedKeys = source.selectedStepKeys;
  if (plannedLength !== undefined && plannedLength !== 1) throw new RerunRefusedError("invalid-state", "Rerun requires exactly one accepted submission");
  if (new Set(selectedKeys).size !== selectedKeys.length || selectedKeys.some((key) => !descriptor.timeline.some((step) => step.key === key))) {
    throw new RerunRefusedError("invalid-value", "Rerun selection is not eligible in this descriptor");
  }
  if (isInterruptedRerunSource(repositories, run)) return interruptedContinuation(context);
  for (const step of projectStartSteps(descriptor)) {
    if (!selectedKeys.includes(step.key) && (step.control.state === "required"
      || (step.control.state === "omittable" && step.control.forces.some((key) => selectedKeys.includes(key))))) {
      throw new RerunRefusedError("invalid-value", "Rerun selection violates the workflow's required steps or omission cascade");
    }
  }
  if (selectedKeys.length === 0) throw new RerunRefusedError("invalid-value", "Select at least one step to rerun.");
  return undefined;
}

function checkCheckpoint(context: WarningSource, checkpoint: RunCheckpointRecord, node: RuntimeFlowNode | undefined) {
  const { descriptor, run, older, schemaReader } = context;
  const schema = node?.kind === "task" ? node.uses.output : node?.kind === "transaction" ? TransactionOutcomeSchema : undefined;
  const checkIdentity = () => {
    if (checkpoint.workflowId !== descriptor.id || checkpoint.itemId !== run.envelope.itemId
      || checkpoint.attempt > run.envelope.attempt
      || (checkpoint.claimGeneration !== undefined && checkpoint.claimGeneration > run.claimGeneration)
      || checkpoint.descriptorVersion !== run.envelope.descriptorVersion || checkpoint.contractFingerprint !== run.envelope.contractFingerprint) {
      throw new RerunRefusedError("schema-mismatch", "Rerun source checkpoint is invalid");
    }
  };
  checkIdentity();
  if (!older && (schema === undefined || (schemaReader?.({ kind: "task-output", id: checkpointRecordKey(checkpoint) }, checkpoint, checkpoint.output.schemaHash, deriveSchemaHash(schema, "output")) ?? checkpoint.output.schemaHash) !== deriveSchemaHash(schema, "output")
      || !schema.safeParse(checkpoint.output.value).success)) {
    throw new RerunRefusedError("schema-mismatch", "Rerun source checkpoint is invalid");
  }
}

function warningCheckpoints(context: WarningSource) {
  const { repositories, descriptor, run, source, older, schemaReader } = context;
  const checkInput = () => {
    if (!older && ((schemaReader?.({ kind: "run-input", id: run.envelope.runId }, run.input, run.input.parsed.schemaHash, deriveSchemaHash(descriptor.canonicalInput, "output")) ?? run.input.parsed.schemaHash) !== deriveSchemaHash(descriptor.canonicalInput, "output")
      || !descriptor.canonicalInput.safeParse(run.input.parsed.value).success)) {
      throw new RerunRefusedError("schema-mismatch", "Rerun source canonical input is invalid");
    }
  };
  checkInput();
  const checkpoints = repositories.runCheckpoints.listByItem(descriptor.id, run.envelope.itemId)
    .filter((checkpoint) => checkpoint.runId === source.runId);
  const latest = new Map<string, (typeof checkpoints)[number]>();
  for (const checkpoint of checkpoints) {
    const node = descriptorRuntimeNodes(descriptor).find((candidate) => candidate.id === checkpoint.nodeId);
    checkCheckpoint(context, checkpoint, node);
    if (older && node?.kind !== "transaction" && TransactionOutcomeSchema.safeParse(checkpoint.output.value).success) {
      throw new RerunRefusedError("schema-mismatch", "Previous transaction warning evidence is incompatible");
    }
    if (node?.kind === "transaction") {
      try { projectTransactionOutcome(node.commit.uses, checkpoint.output.value, "Rerun warning source", { checkpoint, schemaReader }); }
      catch { throw new RerunRefusedError("schema-mismatch", "Rerun transaction proof is invalid"); }
    }
    retainLatest(latest, checkpoint);
  }
  return latest;
}

function retainLatest(latest: Map<string, RunCheckpointRecord>, checkpoint: RunCheckpointRecord) {
  const previous = latest.get(String(checkpoint.nodeId));
  if (previous === undefined || checkpoint.attempt > previous.attempt
    || (checkpoint.attempt === previous.attempt && (checkpoint.claimGeneration ?? 0) > (previous.claimGeneration ?? 0))) {
    latest.set(String(checkpoint.nodeId), checkpoint);
  }
}

function warningEvidence(context: WarningSource) {
  const { repositories, descriptor, run, source, older, schemaReader } = context;
  const latest = warningCheckpoints(context);
  const gates = repositories.gateResults.listByRun(source.runId).filter(gate => {
    if (gate.runId !== source.runId) throw new RerunRefusedError("schema-mismatch", "Rerun gate evidence is invalid");
    return !older || descriptorRuntimeNodes(descriptor).some(node => String(node.id) === String(gate.gateId));
  });
  for (const gate of gates) {
    const node = descriptorRuntimeNodes(descriptor).find((candidate) => String(candidate.id) === String(gate.gateId));
    if (!older && (node?.kind !== "gate" || (schemaReader?.({ kind: "gate-result", id: canonicalJsonStringify([gate.runId, gate.gateId]) }, gate, gate.result.schemaHash, deriveSchemaHash(node.result, "output")) ?? gate.result.schemaHash) !== deriveSchemaHash(node.result, "output")
      || !node.result.safeParse(gate.result.value).success)) throw new RerunRefusedError("schema-mismatch", "Rerun gate evidence is invalid");
  }
  const gateWasSkipped = recordedGateSkipLookup(repositories, descriptor, run);
  for (const checkpoint of latest.values()) {
    const node = descriptorRuntimeNodes(descriptor).find(node => node.id === checkpoint.nodeId);
    if (node?.kind === "transaction") validateRerunTransactionEvidence({ repositories, descriptor, run, node, checkpoint, checkpoints: latest, gates, schemaReader, gateWasSkipped });
  }
  return { ...context, latest, gates, gateWasSkipped };
}

type WarningEvidence = ReturnType<typeof warningEvidence>;
type Transaction = Extract<RuntimeFlowNode, { kind: "transaction" }>;

function validateCoordinates({ source, latest, descriptor, older, schemaReader, entry, stepOmissions, run }: WarningEvidence) {
  for (const coordinate of source.copiedFrom ?? []) {
    const checkpoint = latest.get(coordinate.nodeId);
    const node = descriptorRuntimeNodes(descriptor).find((candidate) => candidate.id === coordinate.nodeId);
    const outputSchema = node?.kind === "task" ? node.uses.output : node?.kind === "transaction" ? TransactionOutcomeSchema : undefined;
    if (checkpoint === undefined || outputSchema === undefined || (!older && ((schemaReader?.({ kind: "task-output", id: checkpointRecordKey(checkpoint) }, checkpoint, checkpoint.output.schemaHash, deriveSchemaHash(outputSchema, "output")) ?? checkpoint.output.schemaHash) !== deriveSchemaHash(outputSchema, "output")
      || !outputSchema.safeParse(checkpoint.output.value).success))) {
      throw new RerunRefusedError("schema-mismatch", "copied-value source does not match its descriptor output");
    }
    const checkTarget = () => {
      const target = coordinate.targetStepKey === undefined ? entry?.rawInput
        : stepOmissions?.find((omission) => omission.workflow === undefined && omission.step === coordinate.targetStepKey)?.facts;

      if (checkpoint === undefined || checkpoint.contractFingerprint !== run.envelope.contractFingerprint
        || canonicalJsonStringify(field(checkpoint.output.value, coordinate.fieldPath))
          !== canonicalJsonStringify(field(target, coordinate.targetFieldPath))) {
        throw new RerunRefusedError("invalid-value", "copied value does not match its source coordinates");
      }
    };
    checkTarget();
  }
}

function warningOutputs(context: WarningEvidence, node: Transaction) {
  const { repositories, descriptor, source, latest, gates, gateWasSkipped, run, schemaReader } = context;
  const outputs: Record<string, JsonValue> = {};
  const transactionCheckpoint = latest.get(node.id);
  let missingDependency = false;
  for (const dependency of node.dependsOn) {
    const dependencyNode = descriptorRuntimeNodes(descriptor).find(candidate => candidate.id === dependency);
    const checkpoint = latest.get(String(dependency));
    if (checkpoint !== undefined) {
      outputs[String(dependency)] = warningOutput(dependencyNode, checkpoint, schemaReader);
      continue;
    }
    const gate = gates.find((candidate) => String(candidate.gateId) === String(dependency));
    if (gate !== undefined) {
      outputs[String(dependency)] = warningGate(dependencyNode, gate, schemaReader);
      continue;
    }
    const delegated = rerunDelegationOutput(repositories, run, dependencyNode, { historical: false, schemaReader });
    if (delegated !== undefined) outputs[dependency] = delegated;
    else if (!gateWasSkipped(dependencyNode, transactionCheckpoint)
      && !orderOnlyOmission(descriptor.stepOmissions, run.envelope.stepOmissions, node.id, dependency)) missingDependency = true;
  }
  if (missingDependency) {
    if (transactionCheckpoint !== undefined || repositories.writeIntents.listByRun(source.runId)
      .some((intent) => intent.status === "committed" && intent.taskId === node.commit.uses.id && "bindingProof" in intent
        && intent.bindingProof.afterPrepareSpanPath === `${run.envelope.traceId}/${node.id}/prepare`)) {
      throw new RerunRefusedError("invalid-value", "Previous transaction warning evidence is unavailable");
    }
    return undefined;
  }
  return outputs;
}

function warningOutput(dependencyNode: RuntimeFlowNode | undefined, checkpoint: RunCheckpointRecord, schemaReader?: EvidenceSchemaReader) {
  const schema = dependencyNode?.kind === "task" ? dependencyNode.uses.output
    : dependencyNode?.kind === "transaction" ? TransactionOutcomeSchema : undefined;
  if (schema === undefined || (schemaReader?.({ kind: "task-output", id: checkpointRecordKey(checkpoint) }, checkpoint, checkpoint.output.schemaHash, deriveSchemaHash(schema, "output")) ?? checkpoint.output.schemaHash) !== deriveSchemaHash(schema, "output")
    || !schema.safeParse(checkpoint.output.value).success) {
    throw new RerunRefusedError("schema-mismatch", "Previous transaction warning evidence is incompatible");
  }
  return dependencyNode?.kind === "transaction"
    ? JsonValueSchema.parse(projectTransactionOutcome(dependencyNode.commit.uses, checkpoint.output.value, "Rerun warning dependency", { checkpoint, schemaReader })) : checkpoint.output.value;
}

function warningGate(dependencyNode: RuntimeFlowNode | undefined, gate: GateResultRecord, schemaReader?: EvidenceSchemaReader) {
  if (dependencyNode?.kind !== "gate" || (schemaReader?.({ kind: "gate-result", id: canonicalJsonStringify([gate.runId, gate.gateId]) }, gate, gate.result.schemaHash, deriveSchemaHash(dependencyNode.result, "output")) ?? gate.result.schemaHash) !== deriveSchemaHash(dependencyNode.result, "output")
    || !dependencyNode.result.safeParse(gate.result.value).success) {
    throw new RerunRefusedError("schema-mismatch", "Previous transaction warning evidence is incompatible");
  }
  return gate.result.value;
}

function collectWarnings(context: WarningEvidence, continuation: RerunPlan["continuation"]) {
  const { descriptor, repositories, source, run, entry, schemaReader } = context;
  const selected = new Set(source.selectedStepKeys);
  const protectedBindings = retainedRunProtectedBindings(run);
  const nodes = new Set(descriptor.timeline.filter((step) => selected.has(step.key)).flatMap((step) => step.nodes.map((node) => String(node.id))));
  const warnings: RepeatWarning[] = [];
  for (const node of descriptorRuntimeNodes(descriptor)) {
    if (node.kind !== "transaction" || !nodes.has(String(node.id))
      || continuation?.checkpoints.some(row => row.nodeId === node.id)) continue;
    const outputs = warningOutputs(context, node);
    if (outputs === undefined) continue;
    const { system, key, digest } = entry === undefined
      ? boundNaturalKey(node, run.input.parsed.value, outputs, isRetiredRunInput(descriptor, run, schemaReader))
      : boundNaturalKey(node, entry.input.value, outputs, false);
    for (const intent of repositories.writeIntents.listByBusinessKey(system, digest)) {
      if (intent.status !== "committed" && intent.status !== "observed-present") continue;
      if (intent.taskId !== node.commit.uses.id || !matchesKey(intent, { system, key, digest })) throw new RerunRefusedError("schema-mismatch", "Rerun warning natural key is invalid");
      validateRerunWriteProof(node.commit.uses, intent, schemaReader);
      if (node.commit.uses.writeSafety.idempotency.repeat === "forbidden") {
        throw new RerunRefusedError("invalid-state", "This one-time transaction is already recorded. Check its receipt before starting another run.");
      }
      warnings.push(RepeatWarningSchema.parse({ nodeId: node.id, taskId: node.commit.uses.id, system, businessKeyDigest: digest,
        writeIntentId: intent.writeIntentId, evidenceDigest: repeatEvidenceDigest(intent, protectedBindings) }));
    }
  }
  warnings.sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.writeIntentId.localeCompare(b.writeIntentId));
  return { selected, protectedBindings, warnings };
}

function buildWarnings(request: WarningRequest): RerunPlan {
  const { source, descriptor, acknowledgment } = request;
  const context = warningSource(request);
  const continuation = selectedContinuation(context);
  validateCompletedOcr(context);
  const evidence = warningEvidence(context);
  validateCoordinates(evidence);
  const { selected, protectedBindings, warnings } = collectWarnings(evidence, continuation);
  const protection = protectedBindings.length === 0 ? {} : { protectedBindings };
  const warningDigest = sha256Hex(`hrauto:rerun-warnings:v1\0${canonicalJsonStringify(valueFreeProtectedData({
    runId: source.runId, expectedVersion: source.expectedVersion, descriptorFingerprint: descriptor.contractFingerprint,
    selectedStepKeys: [...selected].sort(), warnings, ...protection,
  }, protectedBindings))}`);
  return RerunPlanSchema.parse({ source, warnings, warningDigest, ...protection,
    ...(continuation === undefined ? {} : { continuation }), ...(acknowledgment === undefined ? {} : { acknowledgment }) });
}

export { rerunEvidenceReader, validateRerunTransactionEvidence, validateRerunWriteProof } from "./rerun-evidence.js";
