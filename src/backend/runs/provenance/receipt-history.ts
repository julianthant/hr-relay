import type { RunRecord } from "../../../models/run/record.js";
import { readRunPreviewResult, deriveCheckpointOutputDigest, terminalEvidenceResult, type RunResultRecord, type RunPreviewResult } from "../../../models/run/result.js";
import { evidenceLeaves, redactEvidenceLeaf, type EvidenceLeaf, type EvidenceValueScope } from "../../../models/trust/evidence-classification.js";
import { deriveEvidenceEntryId, evidenceEntryRef } from "../../../models/trust/evidence-identity.js";
import type { RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { GateResultRecord } from "../../../models/workflow/gates.js";
import type { EvidenceEntryId } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { findHistoricalReceiptWrite, readReusedReceiptWrite, type ReadConfirmedWrite, type ReceiptBuildInput, type ReceiptWriteEvidence } from "./receipt-persistence.js";
import { type Fact, type Decision, type Verification, type GateEvidenceInput, type ProtectReceiptField, protectReceiptFact,
  protectReceiptAction, receiptVerdict, settlementWarnings, assertEvidenceRefsResolve, previewWarningSummary } from "./receipt-entries.js";
import { transactionOutputValue, recordedTransactionOutcome, retainedWriteProof, transactionDecisions, commitActionOf } from "./receipt-write-proof.js";
import { provenanceFor, pickCheckpoint, checkpointReuse, assertionDecision, observationFact } from "./receipt-observations.js";
import { emitGateEvidence } from "./receipt-gates.js";

type HistoricalInput = {
  readConfirmedWrite: ReadConfirmedWrite | undefined;
  readReusedWrite: ReceiptBuildInput["readReusedWrite"];
  receipt: RunEvidenceReceipt;
  run: RunRecord;
  result: RunResultRecord;
  receiptId: RunEvidenceReceipt["receiptId"];
  inputFacts: Fact[];
  protect: ProtectReceiptField;
  omittedSteps: readonly string[];
  checkpoints: readonly RunCheckpointRecord[];
  gates: readonly GateResultRecord[];
  writes: readonly ReceiptWriteEvidence[];
  failure?: FailureRecord;
};

const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);

function verifySettlement(input: HistoricalInput) {
  const { run, receipt, receiptId } = input;
  const { envelope, lifecycle } = run;
  if (lifecycle.state !== "terminal" || receipt.receiptId !== receiptId || receipt.runId !== envelope.runId
    || receipt.traceId !== envelope.traceId || receipt.workflowId !== envelope.workflow || receipt.attempt !== envelope.attempt
    || receipt.descriptorFingerprint !== envelope.contractFingerprint || receipt.configFingerprint !== envelope.configFingerprint
    || receipt.generatedAt !== lifecycle.endedAt || !matchesSettlement(input, lifecycle.outcome)) {
    throw new Error("receipt-settlement-identity-mismatch");
  }
  const verdict = receiptVerdict(lifecycle.outcome, receipt);
  if (receipt.confidence !== verdict.confidence || receipt.result !== verdict.result) throw new Error("receipt-settlement-verdict-conflict");
  assertEvidenceRefsResolve(receipt);
  if (!same(receipt.input, input.inputFacts)) throw new Error("receipt-input-conflict");
  return lifecycle;
}

function matchesSettlement(input: HistoricalInput, outcome: string) {
  const { receipt, run: { envelope } } = input;
  return !((receipt.retryOf.state === "present" ? receipt.retryOf.value : undefined) !== envelope.retryOf
    || (receipt.failure.state === "present" ? receipt.failure.value : undefined) !== input.failure?.failureId
    || (receipt.result === "failed") !== (outcome === "failed")
    || (receipt.result === "cancelled") !== (outcome !== "failed" && outcome !== "done"));
}

function historicalOutputs(input: HistoricalInput, lifecycle: ReturnType<typeof verifySettlement>) {
  const { receipt, result, receiptId, writes, run: { envelope } } = input;
  const preview = readRunPreviewResult(result);
  if (preview !== undefined && !envelope.dryRun) throw new Error("receipt-preview-conflict");
  const leaves = terminalEvidenceResult(result) === undefined && preview === undefined ? evidenceLeaves(result.result.value) : [];
  if (leaves.length !== receipt.output.length) throw new Error("receipt-output-conflict");
  const id = (kind: Parameters<typeof deriveEvidenceEntryId>[1], key: string) => deriveEvidenceEntryId(receiptId, kind, key);
  assertHistoricalNotRun(receipt, result, id);
  const terminalCheck = receipt.verification.find(row => row.id === id("verification", "completion.terminal-result"));
  const previewWarning = receipt.warnings.find(row => row.id === id("warning", "dry-run-preview"));
  if (preview !== undefined && (previewWarning?.code !== "DRY_RUN_PREVIEW" || !previewWarning.loadBearing
    || previewWarning.summary !== previewWarningSummary(preview, previewWarning.summary))) throw new Error("receipt-preview-conflict");
  const expectedWarnings = settlementWarnings(id, input.failure, input.omittedSteps, writes);
  if (previewWarning !== undefined) expectedWarnings.push({ ...previewWarning, evidence: [] });
  const remainingReuse = new Map(receipt.reuse.map(row => [String(row.id), row]));
  verifyTerminalMarker({ receipt, terminalCheck, preview, previewWarning, lifecycle });
  verifyOutputs(input, id, leaves);
  return { id, expectedWarnings, remainingReuse };
}

function verifyTerminalMarker({ receipt, terminalCheck, preview, previewWarning, lifecycle }: {
  receipt: RunEvidenceReceipt;
  terminalCheck: RunEvidenceReceipt["verification"][number] | undefined;
  preview: RunPreviewResult | undefined;
  previewWarning: RunEvidenceReceipt["warnings"][number] | undefined;
  lifecycle: ReturnType<typeof verifySettlement>;
}) {
  const terminalVerdict = preview !== undefined ? "unknown" : lifecycle.outcome === "done" ? "verified" : "absent";
  if (terminalCheck?.obligation !== "completion.terminal-result" || !terminalCheck.mandatory
    || terminalCheck.verdict !== terminalVerdict || !same(terminalCheck.evidence, receipt.output.map(row => evidenceEntryRef(row.id)))
    || (preview !== undefined) !== (previewWarning !== undefined)) {
    throw new Error("receipt-terminal-result-conflict");
  }
}

function verifyOutputs({ result, receipt, protect, run: { envelope } }: HistoricalInput, id: GateEvidenceInput["entryId"], leaves: readonly EvidenceLeaf[]) {
  const outputRefs = result.dependencies.map(dep => evidenceEntryRef(id("verification", `node.${dep.nodeId}`)));
  for (const leaf of leaves) {
    const fact = receipt.output.find(row => row.id === id("output", leaf.path));
    if (fact?.state !== "satisfied" || fact.field !== leaf.field || fact.source.kind !== "derived"
      || !same(fact.source.evidence, outputRefs.length ? outputRefs : [evidenceEntryRef(id("verification", "completion.terminal-result"))])
      || !same(fact.value, protect(redactEvidenceLeaf({ kind: "workflow-result", workflowId: envelope.workflow }, leaf)))) {
      throw new Error("receipt-output-conflict");
    }
  }
}

function historicalRows(input: HistoricalInput) {
  const lifecycle = verifySettlement(input);
  const { id, remainingReuse, expectedWarnings } = historicalOutputs(input, lifecycle);
  const { receipt, protect, result } = input;
  const observations = new Map(receipt.observations.map(fact => [String(fact.id), fact]));
  const actions = new Map(receipt.actions.map(action => [action.id, action]));
  const checkObservation = (nodeId: string, leaf: EvidenceLeaf, scope: EvidenceValueScope, source: Fact["source"]) => {
    const factId = id("observation", `${nodeId}.${leaf.path}`), fact = observations.get(factId);
    if (fact?.state !== "satisfied" || fact.field !== leaf.field || !same(fact.source, source)
      || !same(fact.value, protect(redactEvidenceLeaf(scope, leaf)))) throw new Error(`receipt-observation-conflict: ${nodeId}`);
    observations.delete(factId);
  };
  const writeDecisions = new Map(receipt.decisions.filter(row => row.kind === "dedupe").map(row => [String(row.id), row]));
  const assertions = new Map(receipt.decisions.filter(row => row.kind === "assertion").map(row => [String(row.id), row]));
  const nodeOrder = new Map(receipt.verification.flatMap((row, index) =>
    row.obligation.startsWith("node.") && row.id === id("verification", row.obligation)
      ? [[evidenceEntryRef(row.id), { id: row.id, index }] as const] : []));
  const terminalByNode = new Map(result.dependencies.map(dependency => [dependency.nodeId, dependency]));
  return { ...input, envelope: input.run.envelope, lifecycle, id, remainingReuse, expectedWarnings, observations, actions, checkObservation, writeDecisions, assertions, nodeOrder, terminalByNode };
}

type History = ReturnType<typeof historicalRows>;
type HistoricalNode = NonNullable<ReturnType<typeof historicalNode>>;

function verifyGates(context: History) {
  const { receipt, gates, id, envelope, observations, protect } = context;
  const gateDecisions = new Map(receipt.decisions.filter(row => row.kind === "gate").map(row => [String(row.id), row]));
  for (const gate of gates) {
    const verificationId = id("verification", `node.${gate.nodeId}`);
    const issued = receipt.verification.find(row => row.id === verificationId);
    const facts: Fact[] = [], decisions: Decision[] = [], verification: Verification[] = [];
    emitGateEvidence({ stored: gate, nodeId: gate.nodeId, currentRunId: envelope.runId, workflowId: envelope.workflow,
      verificationId, mandatory: issued?.mandatory ?? false, declaredDetails: new Set(), entryId: id,
      evidence: { factIds: new Map(), values: new Map() }, observations: facts, decisions, verification, composition: receipt.composition });
    if (issued === undefined || !same(verification[0], issued)) throw new Error("receipt-gate-verification-conflict");
    for (const expected of decisions) {
      const recorded = gateDecisions.get(expected.id);
      if (recorded === undefined || !same(recorded, expected)) throw new Error("receipt-gate-decision-conflict");
      gateDecisions.delete(expected.id);
    }
    for (const expected of facts) {
      const recorded = observations.get(expected.id);
      if (recorded === undefined || !same(recorded, protectReceiptFact({ ...expected, mandatory: recorded.mandatory }, protect))) throw new Error("receipt-gate-fact-conflict");
      observations.delete(expected.id);
    }
  }
  if (gateDecisions.size !== 0) throw new Error("receipt-gate-decision-conflict");
}

function isReplay(record: RunCheckpointRecord, { envelope, run }: History) {
  return record.runId !== envelope.runId || record.attempt !== envelope.attempt
    || Number(record.claimGeneration) !== Number(run.claimGeneration);
}

function historicalNode(context: History, nodeId: RunCheckpointRecord["nodeId"]) {
  const { checkpoints, envelope, terminalByNode, actions, id, receipt, remainingReuse, lifecycle, expectedWarnings } = context;
  const record = pickCheckpoint(checkpoints, nodeId, envelope, terminalByNode.get(nodeId));
  if (record === undefined) return undefined;
  const read = actions.get(id("action", `${nodeId}.read`)), commit = actions.get(id("action", `${nodeId}.commit`));
  const marker = receipt.verification.find(row => row.id === id("verification", `node.${nodeId}`));
  if (marker === undefined && read === undefined && commit === undefined && record.runId !== envelope.runId) return undefined;
  if (marker?.obligation !== `node.${nodeId}`) throw new Error("receipt-checkpoint-verification-missing");
  const reuse = remainingReuse.get(id("reuse", nodeId));
  const replayed = isReplay(record, context);
  if (reuse !== undefined) {
    const checked = checkpointReuse(id, nodeId, record, { generatedAt: lifecycle.endedAt, replayed, limit: reuse.freshnessLimitMs });
    if (!same(checked.reuse, reuse) || record.assertion !== undefined) throw new Error("receipt-checkpoint-reuse-conflict");
    if (checked.warning !== undefined) expectedWarnings.push(checked.warning);
    remainingReuse.delete(reuse.id);
  }
  const fields = evidenceLeaves(commit === undefined ? record.output.value : transactionOutputValue(record));
  const asserted = record.assertion;
  const citations = fields.map(leaf => evidenceEntryRef(id("observation", `${nodeId}.${leaf.path}`)));
  return { ...context, nodeId, record, marker, read, commit, fields, asserted, citations, replayed };
}

function verifyNode(context: HistoricalNode) {
  const { marker, asserted, citations, read, commit, record, actions } = context;
  if (marker.verdict !== (asserted === undefined ? "verified" : "present") || !same(marker.evidence, citations)) {
    throw new Error("receipt-checkpoint-verification-conflict");
  }
  if (asserted !== undefined && (read !== undefined || commit !== undefined
    || record.provenance.some(fact => fact.source !== "operator"))) throw new Error("receipt-assertion-conflict");
  if (asserted !== undefined) return verifyAssertion(context, asserted);
  const confirmedAction = commit === undefined ? undefined : verifyCommit(context, commit);
  verifyObservations(context, confirmedAction);
  if (read !== undefined) {
    verifyRead(read, record);
    actions.delete(read.id);
  }
}

function verifyRead(read: RunEvidenceReceipt["actions"][number], record: RunCheckpointRecord) {
  if (read.occurredAt !== record.writtenAt || read.writeState !== "not-attempted"
      || read.kind !== "external-read" && read.kind !== "local-projection") throw new Error("receipt-read-action-conflict");
}

function verifyAssertion(input: HistoricalNode, asserted: NonNullable<RunCheckpointRecord["assertion"]>) {
  const { fields, observations, id, nodeId, citations, assertions, checkObservation } = input;
  const first = fields[0];
  const source = first === undefined ? undefined : observations.get(id("observation", `${nodeId}.${first.path}`))?.source;
  if (source?.kind !== "operator-assertion" || !input.omittedSteps.includes(asserted.step)) throw new Error("receipt-assertion-conflict");
  const decision = assertionDecision(id, nodeId, { taskId: source.taskId, assertion: asserted, factRefs: citations });
  const stored = assertions.get(decision.id);
  if (stored === undefined || !same(decision, stored)) throw new Error("receipt-assertion-decision-conflict");
  assertions.delete(decision.id);
  for (const leaf of fields) {
    checkObservation(nodeId, leaf, { kind: "task-output", taskId: source.taskId },
      { kind: "operator-assertion", taskId: source.taskId, step: asserted.step, assertedAt: asserted.assertedAt });
  }
}

function verifyObservations(context: HistoricalNode, confirmedAction: EvidenceEntryId | undefined) {
  const { fields, id, nodeId, observations, commit, read, record, receipt, replayed, protect } = context;
  let declaredUpstream: readonly EvidenceEntryId[] | undefined;
  for (const leaf of fields) {
    const factId = id("observation", `${nodeId}.${leaf.path}`), fact = observations.get(factId);
    const action = commit ?? read;
    if (action === undefined || fact === undefined) throw new Error("receipt-checkpoint-action-missing");
    const superseded: Fact[] = [];
    const provenance = provenanceFor(record, commit === undefined ? leaf.path : `output.value.${leaf.path}`);
    if (confirmedAction === undefined && provenance?.source === "derived" && provenance.correctedAt === undefined) {
      declaredUpstream = verifyUpstream(context, fact, factId, declaredUpstream);
    }
    const expected = observationFact({ composition: receipt.composition, factId, entryId: id, nodeId, taskId: action.taskId,
      leaf, scope: { kind: "task-output", taskId: action.taskId }, provenance, confirmedAction,
      replayed,
      checkpointFingerprint: deriveCheckpointOutputDigest(record.output), writtenAt: record.writtenAt, upstream: declaredUpstream ?? [],
      mandatory: fact.mandatory, supersededFacts: superseded });
    if (!same(fact, protectReceiptFact(expected, protect))) throw new Error(`receipt-checkpoint-fact-conflict: ${nodeId}`);
    observations.delete(factId);
    for (const old of superseded) {
      if (!same(old, observations.get(old.id))) throw new Error("receipt-superseded-fact-conflict");
      observations.delete(old.id);
    }
  }
}

function verifyCommit(input: HistoricalNode, commit: RunEvidenceReceipt["actions"][number]) {
  const { record, writes, envelope, actions, id, nodeId, readConfirmedWrite, protect, receipt, writeDecisions } = input;
  const outcome = recordedTransactionOutcome(record);
  const reused = readReusedReceiptWrite(input.readReusedWrite, record, commit.taskId);
  const { intent } = reused ?? findHistoricalReceiptWrite(writes, commit.taskId, envelope, outcome);
  const prepare = actions.get(id("action", `${nodeId}.prepare`));
  if (prepare?.kind !== "prepare" || prepare.writeState !== "prepared"
    || prepare.occurredAt !== record.writtenAt || commit.proved === undefined) throw new Error("receipt-write-owner-conflict");
  const expected = commitActionOf({ id: commit.id, taskId: intent.taskId, occurredAt: record.writtenAt, intent });
  expected.proved = retainedWriteProof({ intent, outcome, record, envelope, readConfirmedWrite, reusedPublication: reused?.publication });
  const operatorConfirmed = expected.proved.proofSource === "operator-attestation";
  if (operatorConfirmed) expected.writeState = "operator-confirmed";
  if (!same(commit, protectReceiptAction(expected, protect))) throw new Error("receipt-write-proof-conflict");
  for (const decision of transactionDecisions(id, nodeId, { actionId: commit.id, outcome, intent, operatorConfirmed })) {
    const recorded = receipt.decisions.find(row => row.id === decision.id);
    if (recorded === undefined || !same(recorded, decision)) throw new Error("receipt-write-decision-conflict");
    writeDecisions.delete(decision.id);
  }
  actions.delete(prepare.id);
  actions.delete(commit.id);
  return operatorConfirmed ? commit.id : undefined;
}

export function checkHistoricalReceipt(input: HistoricalInput) {
  const context = historicalRows(input);
  verifyGates(context);
  const { checkpoints, remainingReuse, receipt, expectedWarnings, assertions, writeDecisions, observations, actions } = context;
  for (const nodeId of new Set(checkpoints.map(row => row.nodeId))) {
    const node = historicalNode(context, nodeId);
    if (node !== undefined) verifyNode(node);
  }
  if (remainingReuse.size !== 0) throw new Error("receipt-checkpoint-reuse-conflict");
  const recordedWarnings = new Map(receipt.warnings.map(row => [String(row.id), row]));
  if (expectedWarnings.length !== receipt.warnings.length || expectedWarnings.some(expected => {
    const recorded = recordedWarnings.get(expected.id);
    return recorded === undefined || !same(expected, recorded);
  })) throw new Error("receipt-warning-conflict");
  if (assertions.size !== 0) throw new Error("receipt-assertion-decision-conflict");
  if (writeDecisions.size !== 0) throw new Error("receipt-write-decision-conflict");
  if (observations.size || actions.size) throw new Error("receipt-evidence-owner-missing");
}

function assertHistoricalNotRun(receipt: RunEvidenceReceipt, result: RunResultRecord, id: GateEvidenceInput["entryId"]): void {
  for (const { state, nodeId } of result.dependencies) {
    if (state !== "not-run") continue;
    const marker = receipt.verification.find(row => row.id === id("verification", `node.${nodeId}`));
    const decision = receipt.decisions.find(row => row.id === id("decision", `not-run.${nodeId}`));
    if (marker?.obligation !== `node.${nodeId}` || marker.verdict !== "absent" || marker.mandatory
      || decision?.kind !== "branch" || decision.outcome !== "not-taken"
      || marker.evidence.length !== 1 || marker.evidence[0] !== evidenceEntryRef(decision.id)) {
      throw new Error(`receipt-not-run-conflict: ${nodeId}`);
    }
  }
}

function verifyUpstream({ nodeOrder, marker }: HistoricalNode, fact: RunEvidenceReceipt["observations"][number],
  factId: EvidenceEntryId, declaredUpstream: readonly EvidenceEntryId[] | undefined) {
  if (fact.source.kind !== "derived") throw new Error("receipt-checkpoint-source-conflict");
  const refs = fact.source.evidence;

  const upstream = refs.length === 1 && refs[0] === evidenceEntryRef(factId) ? [] : refs.map(ref => {
    const source = nodeOrder.get(ref), target = nodeOrder.get(evidenceEntryRef(marker.id));
    if (source === undefined || target === undefined || source.index >= target.index) throw new Error("receipt-checkpoint-source-conflict");
    return source.id;
  });
  if (new Set(upstream).size !== upstream.length || (declaredUpstream !== undefined && !same(declaredUpstream, upstream))) {
    throw new Error("receipt-checkpoint-source-conflict");
  }
  return upstream;
}
