import assert from "node:assert/strict";
import { navigationPlugin } from "../../../../src/backend/assistant/plugins/navigation/index.js";
import { ASSISTANT_FAILURES } from "../../../../src/models/dashboard/assistant.js";
import type { AssistantScenario } from "../../../support/helpers/assistant-scenario.js";

const unused = () => { throw new Error("page navigation does not read data"); };

export const navigation: AssistantScenario = {
  name: "Assistant opens an explicitly requested dashboard page",
  budget: { largestRequest: 2500, total: 12500 },
  plugins: [navigationPlugin({ search: unused, workbooks: unused })],
  turns: [{
    message: "What is the Analytics page for?",
    provider: ["Analytics shows run results over time."],
    check({ envelope, requests, proposalStarts, sessionStarts }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
      assert.equal(envelope.result.reply.navigation, undefined);
      assert.match(requests[0].tools[0].tools.find(tool => tool.name === "navigate")?.description ?? "", /only when the operator explicitly asks/u);
      assert.equal(proposalStarts + sessionStarts, 0);
    },
  }, {
    message: "Open Analytics.",
    provider: [{ tool: "navigate", args: { target: { kind: "page", page: "analytics" } } }, "Opened Analytics."],
    check({ envelope, requests, proposalStarts, sessionStarts }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
      assert.deepEqual(envelope.result.reply.navigation, { kind: "page", page: "analytics" });
      const output = requests[1].input.at(-1);
      assert.ok(output && "type" in output && output.type === "function_call_output");
      assert.deepEqual(JSON.parse(output.output), { status: "ready" });
      assert.equal(proposalStarts + sessionStarts, 0);
    },
  }, {
    message: "Open Settings.",
    provider: [{ tool: "navigate", args: { target: { kind: "page", page: "settings" } } }, "Settings is unavailable."],
    check({ envelope, requests, proposalStarts, sessionStarts }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "no-reply");
      assert.equal(envelope.result.reason, "ASSISTANT_RESPONSE_REFUSED");
      const output = requests[1].input.at(-1);
      assert.ok(output && "type" in output && output.type === "function_call_output");
      assert.deepEqual(JSON.parse(output.output), { error: "ASSISTANT_RESPONSE_REFUSED", text: ASSISTANT_FAILURES.ASSISTANT_RESPONSE_REFUSED });
      assert.equal(proposalStarts + sessionStarts, 0);
    },
  }],
};
