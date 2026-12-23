import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { ChatGptDeliveryUncertainError } from "../../../src/backend/accounts/chatgpt-account-service.js";
import { assistantWorkflowFacts } from "../../../src/backend/assistant/plugins/workflows/facts.js";
import { workflowsPlugin } from "../../../src/backend/assistant/plugins/workflows/index.js";
import { createAssistantM1Service } from "../../../src/backend/assistant/service.js";
import { assistantM1HistoryFixture } from "../../support/helpers/assistant-m1-history-fixture.js";
import { chatGptFixture } from "../../support/helpers/chatgpt-account-fixtures.js";
import { partialTextStream } from "../../support/helpers/chatgpt-response-stream.js";

it("settles an interrupted Responses POST as delivery-unknown when the diagnostic write fails", async () => {
  const account = await chatGptFixture();
  const now = account.clock.now().toISOString();
  const storage = assistantM1HistoryFixture({ now, acceptedAt: now, profileId: account.admission.profileBinding.profileId });
  try {
    await account.connected();
    const diagnosticError = new Error("Synthetic diagnostic write failure");
    account.service.setDebugEvents({ emit() { throw diagnosticError; } });
    account.setSse(partialTextStream("Incomplete fixture response"));
    const facts = assistantWorkflowFacts([]);
    let inferenceError: unknown;
    const assistant = createAssistantM1Service({
      account: { ...account.service, async inferAssistant(request, signal, assertCurrent) {
        try { return await account.service.inferAssistant(request, signal, assertCurrent); }
        catch (error) { inferenceError = error; throw error; }
      } },
      clock: account.clock, history: () => storage.history, atomic: storage.outer,
      owner: () => ({ profileId: storage.profileId(), epoch: storage.epoch() }), actorId: "local-operator",
      selectedModel: () => ({ preference: { slug: "gpt-6.1-sol", effort: "medium" }, assertCurrent() {} }),
      runReferenceLabel: () => "Synthetic run", facts: () => facts,
      tools: () => ({ plugins: [workflowsPlugin(() => facts)], bindings: () => [] }), debugEvents: { emit() {} },
    });
    const conversationId = storage.create(), messageId = randomUUID();
    const input = { conversationId, messageId, expectedRevision: storage.revision(conversationId), message: "Explain" };
    const signal = new AbortController().signal;

    const result = await assistant.respond(input, signal);
    const posts = () => account.calls.filter(({ url, init }) => url.endsWith("/responses") && init.method === "POST").length;
    assert.equal(posts(), 1);
    assert.equal(result.receipt?.delivery, "delivery-unknown");
    assert.equal(storage.restart().conversation(conversationId, now)?.messages.find(message => message.id === messageId)?.delivery, "delivery-unknown");
    assert.ok(inferenceError instanceof ChatGptDeliveryUncertainError);
    assert.equal(inferenceError.code, "CHATGPT_OCR_INCOMPLETE");
    assert.equal(inferenceError.cause, diagnosticError);
    assert.equal((await assistant.respond(input, signal)).receipt?.delivery, "delivery-unknown");
    assert.equal(posts(), 1);
  } finally {
    storage.database.close();
    await account.cleanup();
  }
});
