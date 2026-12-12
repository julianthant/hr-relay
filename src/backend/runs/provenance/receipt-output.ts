import { readRunPreviewResult, deriveTerminalDependencyDigest, type RunResultRecord } from "../../../models/run/result.js";
import { evidenceLeaves, redactEvidenceLeaf, type EvidenceValueScope } from "../../../models/trust/evidence-classification.js";
import { evidenceEntryRef } from "../../../models/trust/evidence-identity.js";
import { obligationsFor, type EvidenceObligation, type EvidenceObligationSource } from "../../../models/trust/evidence-obligations.js";
import { ErrorCodeSchema, type EvidenceEntryId } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { workflowDryRunSupport } from "../../../workflow-kit/workflow.js";
import { type Fact, type Verification, type NodeEvidence, settlementWarnings, previewWarningSummary, type ReceiptContext } from "./receipt-entries.js";
import type { Walk } from "./receipt-nodes.js";

function derivedResultEvidence(
  result: RunResultRecord,
  byNode: ReadonlyMap<string, NodeEvidence>,
  fallback: EvidenceEntryId,
): readonly string[] {
  const refs = result.dependencies
    .map((dependency) => byNode.get(String(dependency.nodeId))?.verificationId)
    .filter((value): value is EvidenceEntryId => value !== undefined)
    .map(evidenceEntryRef);
  return refs.length > 0 ? refs : [evidenceEntryRef(fallback)];
}

interface ObligationContext {
  readonly obligationId: EvidenceEntryId;
  readonly inputValues: ReadonlyMap<string, unknown>;
  readonly resultValues: ReadonlyMap<string, unknown>;
  readonly resultFacts: readonly Fact[];
  readonly byNode: ReadonlyMap<string, NodeEvidence>;
}

interface ResolvedObligationSource {
  readonly source: EvidenceObligationSource;
  readonly value: unknown;
  readonly ref?: string;
}

function resolveSource(
  source: EvidenceObligationSource,
  context: ObligationContext,
): ResolvedObligationSource | undefined {
  if (source.kind === "workflow-result") {
    if (!context.resultValues.has(source.path)) return undefined;
    const index = [...context.resultValues.keys()].indexOf(source.path);
    const fact = context.resultFacts[index];
    return { source, value: context.resultValues.get(source.path), ...(fact === undefined ? {} : { ref: evidenceEntryRef(fact.id) }) };
  }
  if (source.kind === "workflow-input") {
    if (!context.inputValues.has(source.path)) return undefined;
    return { source, value: context.inputValues.get(source.path) };
  }
  const node = context.byNode.get(String(source.nodeId));
  if (node === undefined) return undefined;
  let path = String(source.path);
  let value = node.values.get(path);
  if (!node.values.has(path)) {
    const parts = path.split(".");
    path = parts.shift() ?? "";
    value = node.values.get(path);
    for (const part of parts) {
      if (value === null || typeof value !== "object") return undefined;
      value = Array.isArray(value) ? value[Number(part)] : (value as Record<string, unknown>)[part];
    }
    if (value === undefined) return undefined;
  }
  const factId = node.factIds.get(path);
  return {
    source,
    value,
    ...(factId === undefined ? {} : { ref: evidenceEntryRef(factId) }),
  };
}

function evaluateObligation(obligation: EvidenceObligation, context: ObligationContext): Verification {
  const resolved = obligation.sources
    .map((source) => resolveSource(source, context))
    .filter((entry): entry is ResolvedObligationSource => entry !== undefined);
  const evidence = resolved
    .map((entry) => entry.ref)
    .filter((ref): ref is string => ref !== undefined);

  const base = { id: context.obligationId, obligation: obligation.obligation, mandatory: obligation.mandatory, evidence };
  const [only] = resolved;
  if (only === undefined) return { ...base, verdict: "absent" };
  if (obligation.rule === "equals-literal") {
    return { ...base, verdict: only.value === obligation.literal ? "verified" : "ambiguous" };
  }
  if (resolved.length !== obligation.sources.length || resolved.some(entry => entry.value === null)) {
    return { ...base, verdict: "unknown" };
  }
  const canonical = resolved.map((entry) => canonicalJsonStringify(entry.value));
  const agree = canonical.every((value) => value === canonical[0]);
  return { ...base, verdict: agree ? "verified" : "ambiguous" };
}

function receiptPreview(context: ReceiptContext) {
  const { result, descriptor, envelope, lifecycle } = context;
  const preview = readRunPreviewResult(result);
  const support = workflowDryRunSupport(descriptor);
  const ordinaryRead = envelope.parent !== undefined && support.state === "unsupported" && support.reason === "no-transaction-node";
  if (preview !== undefined && (!envelope.dryRun || lifecycle.outcome !== "done")
    || envelope.dryRun && lifecycle.outcome === "done" && preview === undefined && !ordinaryRead) {
    throw new Error(`run ${envelope.runId} has incompatible dry-run and terminal result authority`);
  }
  return preview;
}

function emitOutputs(context: Walk) {
  const { terminalEvidence, verification, terminalResultVerificationId, warnings, entryId, retained } = context;
  const preview = receiptPreview(context);
  if (preview !== undefined) {
    verification.push({
      id: terminalResultVerificationId,
      obligation: "completion.terminal-result",
      mandatory: true,

      verdict: "unknown",
      evidence: [],
    });

    warnings.push({
      id: entryId("warning", "dry-run-preview"), code: ErrorCodeSchema.parse("DRY_RUN_PREVIEW"),
      summary: previewWarningSummary(preview, retained?.warnings.find(row => row.code === "DRY_RUN_PREVIEW")?.summary),
      loadBearing: true, evidence: [],
    });
  } else if (terminalEvidence === undefined) {
    emitResult(context);
  } else {
    verification.push({
      id: terminalResultVerificationId,
      obligation: "completion.terminal-result",
      mandatory: true,
      verdict: "absent",
      evidence: [],
    });
  }
  return preview;
}

export function completeOutputs(context: Walk) {
  const { descriptor, verification, entryId, inputValues, outputs, terminalEvidence, result, byNode, warnings, failure, omittedSteps, writes, retained, observations } = context;
  const preview = emitOutputs(context);
  for (const obligation of obligationsFor(descriptor.id)) {
    verification.push(evaluateObligation(obligation, {
      obligationId: entryId("verification", obligation.obligation),
      inputValues,
      resultFacts: outputs,
      resultValues: terminalEvidence === undefined && preview === undefined ? new Map(evidenceLeaves(result.result.value).map(leaf => [leaf.path, leaf.value])) : new Map(),
      byNode,
    }));
  }

  warnings.push(...settlementWarnings(entryId, failure, omittedSteps, writes));

  if (retained !== undefined) {

    const prior = new Map([...retained.observations, ...retained.verification].map(row => [String(row.id), row.mandatory]));
    for (const row of observations) row.mandatory = prior.get(row.id) ?? row.mandatory;
    for (const row of verification) {
      if (row.obligation !== "completion.terminal-result") row.mandatory = prior.get(row.id) ?? row.mandatory;
    }
  }
}

function emitResult(context: Walk) {
  const { descriptor, result, outputs, entryId, byNode, terminalResultVerificationId, verification } = context;
  const resultScope: EvidenceValueScope = { kind: "workflow-result", workflowId: descriptor.id };
  for (const leaf of evidenceLeaves(result.result.value)) {
    outputs.push({
      id: entryId("output", leaf.path),
      field: leaf.field,
      mandatory: true,
      source: {
        kind: "derived",
        evidence: [...derivedResultEvidence(result, byNode, terminalResultVerificationId)],
      },
      state: "satisfied",
      value: redactEvidenceLeaf(resultScope, leaf),
    });
  }
  verification.push({
    id: terminalResultVerificationId,
    obligation: "completion.terminal-result",
    mandatory: true,
    verdict: deriveTerminalDependencyDigest(result.dependencies) === result.dependencyDigest
      ? "verified"
      : "ambiguous",
    evidence: outputs.map(({ id }) => evidenceEntryRef(id)),
  });
}
