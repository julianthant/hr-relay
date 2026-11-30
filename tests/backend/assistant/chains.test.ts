import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { remainingAssistantChainRows } from "../../../src/backend/assistant/chains.js";
import { AssistantProposalOperationSchema } from "../../../src/models/dashboard/assistant.js";

it("keeps reruns of the same run with a different version or step choice in a Retry draft", () => {
  const input = { kind: "rerun", runId: randomUUID(), expectedVersion: 1, selectedStepKeys: ["first"], reviewed: "a".repeat(64) };
  const row = (operation: unknown) => ({ title: "Rerun", display: { kind: "request" as const }, operation: AssistantProposalOperationSchema.parse(operation) });
  const applied = row(input), remade = row({ ...input, reviewed: "b".repeat(64) });
  const nextVersion = row({ ...input, expectedVersion: 2 }), nextSteps = row({ ...input, selectedStepKeys: ["second"] });
  assert.deepEqual(remainingAssistantChainRows([remade, nextVersion, nextSteps], [applied]), [nextVersion, nextSteps]);
});
