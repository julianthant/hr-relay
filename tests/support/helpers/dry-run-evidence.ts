import { z } from "zod";
import { DryRunAssertionOutcomeSchema } from "../../../src/models/trust/dry-run-scenario-result.js";
import { type DryRunScenarioResult } from "../../../src/models/trust/dry-run-scenario-result.js";
import { ErrorCodeSchema, FailureFingerprintSchema, NodeIdSchema } from "../../../src/rules/identity/ids.js";
import { DryRunWriteSafetyCountsSchema, type DryRunScenarioAnyCase, type DryRunScenarioManifest, type DryRunWriteSafetyCounts } from "../../../src/models/trust/dry-run-scenario.js";

const EvidenceCheckpointSchema = z.strictObject({
  node: z.string().min(1),
  attempt: z.number().int().positive(),
  keyedBy: z.array(z.enum(["workflow", "item", "node", "attempt", "claimGeneration"])).min(1),
});

const EvidenceGateResultSchema = z.strictObject({
  gate: z.string().min(1),
  decision: z.string().min(1),
  resolvedBy: z.string().min(1),
});

const EvidenceReceiptSchema = z.strictObject({
  result: z.enum(["verified-done", "done-with-warnings", "failed", "cancelled", "partial"]),
  confidence: z.enum(["verified", "partial", "unknown"]),
  verification: z.array(z.strictObject({
    obligation: z.string().min(1),
    verdict: z.enum(["verified", "present", "absent", "unknown", "ambiguous"]),
    mandatory: z.boolean(),
  })),
});

const EvidencePreviewSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("would-prepare"),
    subject: z.enum(["match", "mismatch", "unscoped", "not-observed"]),
    staged: z.boolean(),
  }),
  z.strictObject({
    outcome: z.literal("already-present"),
    proofSource: z.enum(["durable-intent", "live-probe"]),
    staged: z.literal(false),
    subject: z.literal("not-observed"),
  }),
]);

const EvidenceTerminalSchema = z.discriminatedUnion("lifecycle", [
  z.strictObject({
    lifecycle: z.literal("done"),
    resultSchema: z.literal("RunDryRunPreviewResultSchema"),
    kind: z.literal("dry-run-preview"),
    externalCommit: z.literal("none"),
    coverage: z.literal("full"),
    previewedNodeIds: z.array(z.string().min(1)).min(1),
    preview: EvidencePreviewSchema,
  }),
  z.strictObject({
    lifecycle: z.literal("done-live-read"),
    resultSchema: z.literal("workflow-result"),
    kind: z.literal("live-read"),
  }),
  z.strictObject({
    lifecycle: z.literal("failed"),
    code: ErrorCodeSchema,
    node: NodeIdSchema,
    fingerprint: FailureFingerprintSchema,
  }),
]);

const DryRunScenarioEvidenceSchema = z.strictObject({
  runAttempt: z.number().int().positive(),
  reachedNodeIds: z.array(z.string().min(1)),
  checkpoints: z.array(EvidenceCheckpointSchema),
  gateResults: z.array(EvidenceGateResultSchema),
  writeSafetyAfter: DryRunWriteSafetyCountsSchema,
  screenshots: z.array(z.strictObject({
    node: NodeIdSchema,
    attempt: z.number().int().positive(),
    sessionId: z.uuid(),
    bundleId: z.uuid(),
    artifactId: z.uuid(),
  })).optional(),
  receipt: EvidenceReceiptSchema,
  terminal: EvidenceTerminalSchema,
});

type AssertionOutcome = DryRunScenarioResult["assertions"][number];

function assertion(
  assertionId: string,
  matches: boolean,
  metReason: string,
  failedReason: string,
): AssertionOutcome {
  return DryRunAssertionOutcomeSchema.parse({
    assertionId,
    verdict: matches ? "met" : "failed",
    reason: matches ? metReason : failedReason,
  });
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

type Evidence = z.infer<typeof DryRunScenarioEvidenceSchema>;
type PreviewCase = Extract<DryRunScenarioAnyCase, { preview: unknown }>;

function matchesPreview(scenarioCase: PreviewCase, evidence: Evidence) {
  return scenarioCase.preview.outcome === "not-reached"
    ? evidence.terminal.lifecycle === "failed"
    : evidence.terminal.lifecycle === "done"
      && evidence.terminal.preview.outcome === scenarioCase.preview.outcome
      && (scenarioCase.preview.outcome === "would-prepare"
        ? evidence.terminal.preview.outcome === "would-prepare"
          && evidence.terminal.preview.subject === scenarioCase.preview.subject
          && evidence.terminal.preview.staged === scenarioCase.preview.staged
        : evidence.terminal.preview.outcome === "already-present"
          && evidence.terminal.preview.proofSource === scenarioCase.preview.proofSource);
}

function matchesTerminal(scenarioCase: DryRunScenarioAnyCase, evidence: Evidence) {
  const actual = evidence.terminal;
  const failed = () => scenarioCase.terminal.lifecycle === "failed" && actual.lifecycle === "failed"
    && actual.code === scenarioCase.terminal.code && actual.node === scenarioCase.terminal.node
    && actual.fingerprint === scenarioCase.terminal.fingerprint;
  if (!("preview" in scenarioCase)) {
    const expected = scenarioCase.terminal;
    return expected.lifecycle === "failed" ? failed() : actual.lifecycle === "done-live-read"
      && actual.resultSchema === expected.resultSchema && actual.kind === expected.kind;
  }
  const expected = scenarioCase.terminal;
  return expected.lifecycle === "failed" ? failed() : actual.lifecycle === "done"
    && actual.resultSchema === expected.resultSchema && actual.kind === expected.kind
    && actual.externalCommit === expected.externalCommit && actual.coverage === expected.coverage
    && same(actual.previewedNodeIds, expected.previewedNodeIds);
}

function writeDeltas(scenarioCase: DryRunScenarioAnyCase, before: DryRunWriteSafetyCounts, evidence: Evidence) {
  const deltas = {
    writeIntents: evidence.writeSafetyAfter.writeIntents - before.writeIntents,
    writeAttempts: evidence.writeSafetyAfter.writeAttempts - before.writeAttempts,
    confirmedOperations: evidence.writeSafetyAfter.confirmedOperations - before.confirmedOperations,
  };
  const expectedDeltas = {
    writeIntents: scenarioCase.durableDeltas.writeIntents,
    writeAttempts: scenarioCase.durableDeltas.writeAttempts,
    confirmedOperations: scenarioCase.durableDeltas.durableOutbox,
  };
  return same(deltas, expectedDeltas);
}

function screenshotAssertions(scenarioCase: DryRunScenarioAnyCase, evidence: Evidence, expectedCheckpoints: readonly { node: string; attempt: number }[]) {
  return scenarioCase.screenshots === undefined ? [] : [assertion("screenshot-actions",
    evidence.screenshots !== undefined
      && same(evidence.screenshots.map(row => row.node), scenarioCase.screenshots.nodes)
      && evidence.screenshots.every(row => expectedCheckpoints.some(checkpoint => checkpoint.node === row.node && checkpoint.attempt === row.attempt))
      && new Set(evidence.screenshots.map(row => `${row.bundleId}:${row.artifactId}`)).size === evidence.screenshots.length,
    "screenshot-actions-match", "screenshot-actions-mismatch")];
}

export function evaluateDryRunScenarioEvidence(
  arm: DryRunScenarioManifest["arm"],
  scenarioCase: DryRunScenarioAnyCase,
  before: DryRunWriteSafetyCounts,
  inputEvidence: unknown,
): readonly AssertionOutcome[] {
  if ((arm === "live-read") === ("preview" in scenarioCase)) {
    throw new Error(`dry-run case ${scenarioCase.caseId} does not belong to the ${arm} arm`);
  }
  const evidence = DryRunScenarioEvidenceSchema.parse(inputEvidence);
  const expectedCheckpoints = scenarioCase.checkpoints.map(({ node, attempt, keyedBy }) => ({
    node,
    attempt: arm === "live-read" ? evidence.runAttempt : attempt,
    keyedBy,
  }));
  const expectedGates = scenarioCase.gateResults.map(({ gate, decision, resolvedBy }) => ({
    gate,
    decision,
    resolvedBy,
  }));
  return Object.freeze([
    assertion("nodes-reached", same(evidence.reachedNodeIds, scenarioCase.nodesReached),
      "nodes-reached-match", "nodes-reached-mismatch"),
    assertion("nodes-excluded", scenarioCase.nodesExcluded.every((node) => !evidence.reachedNodeIds.includes(node)),
      "nodes-excluded-match", "nodes-excluded-reached"),
    assertion("checkpoints", same(evidence.checkpoints, expectedCheckpoints),
      "checkpoints-match", "checkpoints-mismatch"),
    assertion("gate-results", same(evidence.gateResults, expectedGates),
      "gate-results-match", "gate-results-mismatch"),
    assertion("write-safety-deltas", writeDeltas(scenarioCase, before, evidence),
      "write-safety-deltas-zero", "write-safety-deltas-nonzero"),
    assertion("receipt", evidence.receipt.result === scenarioCase.receipt.result
      && evidence.receipt.confidence === scenarioCase.receipt.confidence
      && same(evidence.receipt.verification, scenarioCase.receipt.verification),
    "receipt-match", "receipt-mismatch"),
    assertion("terminal", matchesTerminal(scenarioCase, evidence), "terminal-match", "terminal-mismatch"),
    ...("preview" in scenarioCase ? [assertion("preview", matchesPreview(scenarioCase, evidence), "preview-match", "preview-mismatch")] : []),
    ...screenshotAssertions(scenarioCase, evidence, expectedCheckpoints),
  ]);
}
