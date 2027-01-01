import type { RunRecord } from "../../../models/run/record.js";
import type { TerminalDependencyRecord } from "../../../models/run/result.js";
import { evidenceLeaves, redactEvidenceLeaf, type EvidenceLeaf, type EvidenceValueScope } from "../../../models/trust/evidence-classification.js";
import { deriveEvidenceEntryId, evidenceEntryRef } from "../../../models/trust/evidence-identity.js";
import type { FactProvenance, RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { ErrorCodeSchema, type EvidenceEntryId } from "../../../rules/identity/ids.js";
import type { ReceiptComposition } from "./receipt-persistence.js";
import type { Fact, Decision, Verification, Reuse, Warning, NodeEvidence, GateEvidenceInput } from "./receipt-entries.js";

export function provenanceFor(record: RunCheckpointRecord, lookupPath: string): FactProvenance | undefined {
  return record.provenance
    .filter((fact) => fact.path === lookupPath || lookupPath.startsWith(`${fact.path}.`))
    .sort((left, right) => right.path.length - left.path.length)[0];
}

export function pickCheckpoint(
  records: readonly RunCheckpointRecord[],
  nodeId: string,
  envelope: RunRecord["envelope"],
  dependency: TerminalDependencyRecord | undefined,
): RunCheckpointRecord | undefined {
  const candidates = records.filter(row => row.nodeId === nodeId && row.attempt <= envelope.attempt);
  if (candidates.length === 0) return undefined;
  if (dependency?.state === "not-run") {
    const current = candidates.find(row => row.attempt === envelope.attempt);
    if (current?.assertion !== undefined) {
      throw new Error(
        `run ${envelope.runId}'s terminal record cites node "${nodeId}" as not-run (${dependency.reason}), and its `
        + `checkpoint is marked as an operator assertion for step "${current.assertion.step}"; a receipt may not call an `
        + "asserted value a node that produced nothing",
      );
    }
    if (current !== undefined) throw new Error(`receipt-not-run-conflict: ${nodeId}`);
    return undefined;
  }
  if (dependency?.state === "resolved") {
    const cited = dependency.checkpoint;
    const record = candidates.find(row => row.runId === cited.runId && row.workflowId === cited.workflowId
      && row.itemId === cited.itemId && row.attempt === cited.attempt && row.claimGeneration === cited.claimGeneration);
    if (record === undefined || record.output.schemaHash !== dependency.outputSchemaHash
      || record.descriptorVersion !== dependency.descriptorVersion || record.contractFingerprint !== dependency.contractFingerprint
      || record.implFingerprint !== dependency.implFingerprint) throw new Error(`receipt-checkpoint-citation-mismatch: ${nodeId}`);
    return record;
  }

  return candidates.filter(row => dependency?.state !== "asserted"
    || (row.attempt === envelope.attempt && row.runId === envelope.runId))
    .sort((left, right) => right.attempt - left.attempt || right.claimGeneration - left.claimGeneration)[0];
}

export function checkpointReuse(entryId: GateEvidenceInput["entryId"], id: string, record: RunCheckpointRecord,
  { generatedAt, replayed, limit }: { generatedAt: string; replayed: boolean; limit: number }): { reuse: Reuse; warning?: Warning } {
  const verificationId = entryId("verification", `node.${id}`);
  const corrected = record.provenance.some(fact => fact.correctedAt !== undefined);
  const observedAtMs = record.provenance
    .map((fact) => Date.parse(fact.originalObservedAt))
    .filter((value) => Number.isFinite(value));
  const oldest = observedAtMs.length === 0 ? Date.parse(record.writtenAt) : Math.min(...observedAtMs);
  const ageMs = Math.max(0, Date.parse(generatedAt) - oldest);
  const reuse: Reuse = {
    id: entryId("reuse", id),
    kind: corrected ? "corrected" : replayed ? "checkpoint" : "fresh-live",
    source: evidenceEntryRef(verificationId),
    ageMs,
    freshnessLimitMs: limit,
  };
  if (!replayed || ageMs <= limit) return { reuse };
  return { reuse, warning: {
    id: entryId("warning", `stale-replay.${id}`),
    code: ErrorCodeSchema.parse("REPLAYED_FACT_OLDER_THAN_FRESHNESS_LIMIT"),
    summary: `node "${id}" replayed a checkpoint observed ${String(ageMs)}ms ago against a `
      + `${String(limit)}ms freshness limit; ref workflow-model §5.5's walk proved it feeds no commit `
      + "scheduled in this run, so it is recorded and not load-bearing",
    loadBearing: false,
    evidence: [evidenceEntryRef(verificationId)],
  } };
}

interface AssertedEvidenceInput {
  readonly composition: ReceiptComposition;
  readonly assertion: NonNullable<RunCheckpointRecord["assertion"]>;
  readonly record: RunCheckpointRecord;
  readonly node: RuntimeFlowNode;
  readonly nodeId: string;
  readonly taskId: string;
  readonly scope: EvidenceValueScope;
  readonly declaredDetails: ReadonlySet<string>;
  readonly entryId: (kind: Parameters<typeof deriveEvidenceEntryId>[1], key: string) => EvidenceEntryId;
  readonly evidence: NodeEvidence;
  readonly omittedSteps: readonly string[];
  readonly runId: string;

  readonly citedResolved: boolean;
  readonly observations: Fact[];
  readonly decisions: Decision[];
  readonly verification: Verification[];
}

export function assertionDecision(entryId: GateEvidenceInput["entryId"], nodeId: string, { taskId, assertion, factRefs }:
  { taskId: string; assertion: NonNullable<RunCheckpointRecord["assertion"]>; factRefs: readonly string[] }): Decision {
  const decisionId = entryId("decision", `assertion.${nodeId}`);
  return {
    id: decisionId,
    kind: "assertion",
    outcome: "taken",
    reason: `node "${nodeId}" did not run: the operator omitted step "${assertion.step}" at start, and `
      + `${taskId}'s output was rebuilt at ${assertion.assertedAt} from the facts the operator typed for `
      + "that step. Every field below it is operator-asserted; none of it was observed in a live "
      + "system, and no write was made from this node",
    evidence: [evidenceEntryRef(entryId("verification", `node.${nodeId}`)), ...factRefs],
  };
}

function validateAssertion(input: AssertedEvidenceInput) {
  const { assertion, node, nodeId, record } = input;
  if (node.kind !== "task") {
    throw new Error(
      `node "${nodeId}" (${node.kind}) of run ${input.runId} stores a checkpoint marked as an operator `
      + `assertion for step "${assertion.step}"; only a TASK node is ever asserted — a gate always runs `
      + "and a transaction in an omitted step never runs at all",
    );
  }

  if (input.citedResolved) {
    throw new Error(
      `run ${input.runId}'s terminal record cites node "${nodeId}" as resolved, and its checkpoint is `
      + `marked as an operator assertion for step "${assertion.step}"; a receipt may not call an asserted `
      + "value an observed one",
    );
  }
  if (!input.omittedSteps.includes(assertion.step)) {
    throw new Error(
      `run ${input.runId}'s checkpoint for node "${nodeId}" is asserted for step "${assertion.step}", `
      + `and its envelope omits ${input.omittedSteps.length === 0 ? "no step" : `only ${input.omittedSteps.join(", ")}`}; `
      + "an assertion whose step this run never omitted is not this run's assertion",
    );
  }
  const nonOperator = record.provenance.find((fact) => fact.source !== "operator");
  if (nonOperator !== undefined) {
    throw new Error(
      `run ${input.runId}'s asserted checkpoint for node "${nodeId}" carries a "${nonOperator.source}" `
      + `provenance row at field "${nonOperator.path}"; every leaf of an assertion is operator-sourced, `
      + "and a live or derived row inside one means the marker and the provenance disagree",
    );
  }
}

export function emitAssertedNodeEvidence(input: AssertedEvidenceInput): void {
  const { assertion, record, nodeId, taskId, entryId, evidence } = input;
  validateAssertion(input);
  const source = {
    kind: "operator-assertion" as const,
    taskId,
    step: assertion.step,
    assertedAt: assertion.assertedAt,
  };
  for (const leaf of evidenceLeaves(record.output.value)) {
    const factId = entryId("observation", `${nodeId}.${leaf.path}`);
    evidence.factIds.set(leaf.path, factId);
    evidence.values.set(leaf.path, leaf.value);
    input.observations.push({
      id: factId,
      field: leaf.field,
      mandatory: input.declaredDetails.has(`${nodeId}\u0000${leaf.path}`),
      source,
      state: "satisfied",
      value: redactEvidenceLeaf(input.scope, leaf),
    });
  }

  const factRefs = [...evidence.factIds.values()].map(evidenceEntryRef);
  input.decisions.push(assertionDecision(entryId, nodeId, { taskId, assertion, factRefs }));

  input.verification.push({
    id: evidence.verificationId,
    obligation: `node.${nodeId}`,
    mandatory: true,
    verdict: "present",
    evidence: factRefs,
  });
}

interface ObservationFactInput {
  readonly composition: ReceiptComposition;
  readonly factId: EvidenceEntryId;
  readonly entryId: (kind: Parameters<typeof deriveEvidenceEntryId>[1], key: string) => EvidenceEntryId;
  readonly nodeId: string;
  readonly taskId: string;
  readonly leaf: EvidenceLeaf;
  readonly scope: EvidenceValueScope;
  readonly provenance?: FactProvenance;
  readonly confirmedAction?: EvidenceEntryId | undefined;
  readonly replayed: boolean;
  readonly checkpointFingerprint: string;
  readonly writtenAt: string;
  readonly upstream: readonly EvidenceEntryId[];
  readonly mandatory: boolean;

  readonly supersededFacts: Fact[];
}

export function observationFact(input: ObservationFactInput): Fact {
  const {
    factId, nodeId, taskId, leaf, scope, provenance, replayed, checkpointFingerprint, writtenAt,
  } = input;
  const value = redactEvidenceLeaf(scope, leaf);
  const base = { id: factId, field: leaf.field, mandatory: input.mandatory, state: "satisfied" as const, value };

  if (provenance === undefined) {

    return {
      id: factId,
      field: leaf.field,
      mandatory: input.mandatory,
      source: { kind: "checkpoint", taskId, checkpointFingerprint, observedAt: writtenAt },
      state: "unresolved",
      reason: `node "${nodeId}" stored no provenance row for output field "${leaf.path}", so the `
        + "instant this value was observed is not recoverable from authority",
    };
  }

  if (provenance.correctedAt !== undefined) {
    const supersedes = supersededObservation(input, provenance);
    return { ...base, source: { kind: "operator-correction", supersedes } };
  }
  if (input.confirmedAction !== undefined) {
    return { ...base, source: { kind: "derived", evidence: [evidenceEntryRef(input.confirmedAction)] } };
  }
  if (provenance.source === "operator") {
    throw new Error(
      `node "${nodeId}" stored an operator-sourced provenance row for output field "${leaf.path}" that is `
      + "not an operator correction; only an operator assertion writes one, and an asserted checkpoint's facts "
      + "are emitted from its assertion, never as an observation",
    );
  }

  if (provenance.source === "derived") {
    const evidence: string[] = input.upstream.map(evidenceEntryRef);
    return {
      ...base,
      source: {
        kind: "derived",
        evidence: evidence.length > 0 ? evidence : [evidenceEntryRef(factId)],
      },
    };
  }

  return replayed
    ? { ...base, source: { kind: "checkpoint", taskId, checkpointFingerprint, observedAt: provenance.observedAt } }
    : { ...base, source: { kind: "system", taskId, observedAt: provenance.observedAt } };
}

function supersededObservation(input: ObservationFactInput, provenance: FactProvenance) {
  const { entryId, nodeId, leaf, taskId, checkpointFingerprint } = input;
  const supersededId = entryId("observation", `${nodeId}.${leaf.path}#superseded`);
  input.supersededFacts.push({
    id: supersededId,
    field: leaf.field,
    mandatory: false,
    source: {
      kind: "checkpoint",
      taskId,
      checkpointFingerprint,
      observedAt: provenance.supersedes ?? provenance.originalObservedAt,
    },
    state: "unresolved",
    reason: `superseded by an operator correction at ${provenance.correctedAt}; the checkpoint `
      + "retains only the corrected value, so the pre-correction value is not in authority",
  });
  return supersededId;
}
