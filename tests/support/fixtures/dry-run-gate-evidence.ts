import { createDryRunScenarioFixtures } from "../helpers/dry-run-scenario-fixtures.js";

export const { MANIFEST } = createDryRunScenarioFixtures();

export const GATED_MANIFEST = {
  ...MANIFEST,
  cases: [{
    ...MANIFEST.cases[0],
    nodesReached: ["read", "approval", "write"],
    gateResults: [{ gate: "approval", decision: "approved", resolvedBy: "local-operator" }],
  }],
} as const;

export const READY_EVIDENCE = {
  runAttempt: 1,
  reachedNodeIds: ["read", "approval", "write"],
  checkpoints: [{
    node: "read",
    attempt: 1,
    keyedBy: ["workflow", "item", "node", "attempt", "claimGeneration"],
  }],
  gateResults: [{ gate: "approval", decision: "approved", resolvedBy: "local-operator" }],
  writeSafetyAfter: { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 },
  receipt: {
    result: "partial",
    confidence: "unknown",
    verification: [
      { obligation: "node.read", verdict: "verified", mandatory: false },
      { obligation: "node.write", verdict: "unknown", mandatory: true },
      { obligation: "completion.terminal-result", verdict: "unknown", mandatory: true },
      { obligation: "landing", verdict: "unknown", mandatory: true },
    ],
  },
  terminal: {
    lifecycle: "done",
    resultSchema: "RunDryRunPreviewResultSchema",
    kind: "dry-run-preview",
    externalCommit: "none",
    coverage: "full", previewedNodeIds: ["write"],
    preview: { outcome: "would-prepare", subject: "match", staged: true },
  },
} as const;
