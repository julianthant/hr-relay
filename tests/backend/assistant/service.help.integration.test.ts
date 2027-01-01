import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { createAssistantM1Service, type AssistantM1ServiceOptions } from "../../../src/backend/assistant/service.js";
import { workflowsPlugin } from "../../../src/backend/assistant/plugins/workflows/index.js";
import { assistantWorkflowFacts } from "../../../src/backend/assistant/plugins/workflows/facts.js";
import { AssistantInferenceResultSchema, AssistantM1RequestSchema } from "../../../src/models/dashboard/assistant.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { assistantM1HistoryFixture } from "../../support/helpers/assistant-m1-history-fixture.js";

function helpTurn() {
  const model = "gpt-6.1-sol", now = "2026-01-01T12:00:00.000Z";
  const storage = assistantM1HistoryFixture({ now, acceptedAt: now });
  const facts = () => assistantWorkflowFacts([]);
  const authority = { revision: 1, attemptGeneration: 1, availability: "available" } as const;
  const catalog = { models: [{ slug: model, displayName: "Synthetic" }] };
  const infer = vi.fn<AssistantM1ServiceOptions["account"]["inferAssistant"]>();
  const service = createAssistantM1Service({
    history: () => storage.history, atomic: storage.outer, clock: manualClock(new Date(now)), actorId: "local-operator",
    owner: () => ({ profileId: storage.profileId(), epoch: storage.epoch() }),
    selectedModel: () => ({ preference: { slug: model, effort: "medium" }, assertCurrent() {} }),
    facts, runReferenceLabel: () => assert.fail(), debugEvents: { emit() {} },
    account: { inferAssistant: infer, readAuthority: async () => authority, revalidateAuthority: () => true,
      readAssistantModels: () => catalog, listAssistantModels: async () => ({ catalog, authority }) },
    tools: () => ({ plugins: [workflowsPlugin(facts)], bindings: () => [] }),
  });
  return { storage, service, infer, authority, reply: (output: unknown) => AssistantInferenceResultSchema.parse({ model, output: [output],
    responseId: randomUUID(), usage: { state: "measured", inputTokens: 2, outputTokens: 1, totalTokens: 3 } }) };
}

it.each([
  { topic: "where can I change my assistant shortcut", status: "found", evidence: "Settings → Keyboard",
    answer: "Open Settings → Keyboard and edit Open assistant." },
  { topic: "Check again", status: "ambiguous", evidence: "Do you mean Run checks or Unknown write?",
    answer: "Do you mean Run checks or Unknown write?" },
  { topic: "Check again", screen: "run-checks", status: "found", evidence: "Run dialog → Checks", answer: "Open Checks." },
  { topic: "Check again", screen: "run-logs", status: "found", evidence: "Queue → Run → Logs → Decision", answer: "Open the decision in Logs." },
])("answers a real Assistant help turn for $topic ($screen)", async ({ topic, status, evidence, answer, screen }) => {
  const { storage, service, infer, reply } = helpTurn();
  using _database = storage.database;
  infer.mockResolvedValueOnce(reply({ type: "function_call", namespace: "relay", name: "describe_workflow",
    call_id: randomUUID(), arguments: JSON.stringify({ workflow: `help: ${topic}` }) }));
  infer.mockImplementationOnce(async body => {
    const output = body.input.at(-1);
    assert.ok(output && "type" in output && output.type === "function_call_output");
    assert.ok(output.output.includes(`"status":"${status}"`));
    assert.ok(output.output.includes(evidence));
    assert.doesNotMatch(output.output, /where can I change/u);
    return reply({ type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: answer }] });
  });
  const conversationId = storage.create();
  const response = await service.respond({ conversationId, expectedRevision: storage.revision(conversationId),
    messageId: randomUUID(), message: topic, ...(screen === undefined ? {} : { screen }) }, new AbortController().signal);
  assert.ok(response.kind === "result" && response.result.state === "answered", JSON.stringify(response));
  assert.deepEqual(response.result.reply.parts, [
    { kind: "text", runs: [{ kind: "plain", text: answer }] },
  ]);
  assert.equal(infer.mock.calls.length, 2);
  const [initial] = infer.mock.calls[0];
  assert.ok(initial.input.some(item => "role" in item && item.role === "developer"
    && typeof item.content === "string" && item.content.includes("Cite the returned dashboard location")));
  assert.equal(response.result.reply.navigation, undefined);
});

it("sends every request of a turn with the account authority the turn started on", async () => {
  const { storage, service, infer, authority, reply } = helpTurn();
  using _database = storage.database;
  infer.mockResolvedValueOnce(reply({ type: "function_call", namespace: "relay", name: "describe_workflow",
    call_id: randomUUID(), arguments: JSON.stringify({ workflow: "help: Check again" }) }));
  infer.mockResolvedValueOnce(reply({ type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "Open Checks." }] }));
  const conversationId = storage.create();
  await service.respond({ conversationId, expectedRevision: storage.revision(conversationId),
    messageId: randomUUID(), message: "Check again", screen: "run-checks" }, new AbortController().signal);
  assert.equal(infer.mock.calls.length, 2);
  for (const [, , , used] of infer.mock.calls) assert.equal(used, authority);
});

it("refuses arbitrary screen content at the strict request boundary", () => {
  const request = { conversationId: randomUUID(), expectedRevision: 1, messageId: randomUUID(), message: "Check again" };
  assert.equal(AssistantM1RequestSchema.safeParse({ ...request, screen: "run-checks" }).success, true);
  assert.equal(AssistantM1RequestSchema.safeParse({ ...request, screen: "https://example.invalid" }).success, false);
  assert.equal(AssistantM1RequestSchema.safeParse({ ...request, screen: { label: "synthetic" } }).success, false);
});
