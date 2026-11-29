import assert from "node:assert/strict";
import { AssistantActivityWireSchema } from "../../../../src/models/dashboard/assistant.js";
import type { AssistantScenario } from "../../../support/helpers/assistant-scenario.js";

const day = "2026-10-12", runId = "11111111-1111-4111-8111-111111111111";
const at = `${day}T11:58:00.000Z`, label = "Started Person Lookup";
const run = "[[R1.g1]]";
const rows = AssistantActivityWireSchema.parse({ day, rows: [
  { id: runId, label, at, target: { kind: "run", runId, day, section: "logs" } },
  { id: "22222222-2222-4222-8222-222222222222", label: "Changed a notification", at: `${day}T11:52:00.000Z` },
] });

export const activity: AssistantScenario = {
  name: "What did you do today?",
  budget: { largestRequest: 5000, total: 10000 },
  readActivity: () => rows,
  turns: [{
    message: "What did you do today?",
    provider: [{ tool: "list_today_activity", args: {} }, `${run} and changed a notification.`],
    check({ envelope, requests, proposalStarts, sessionStarts }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
      assert.equal(requests[0]?.tools[0]?.tools.length, 19);
      assert.deepEqual(envelope.result.reply.parts, [{ kind: "text", runs: [
        { kind: "value", value: label }, { kind: "plain", text: " and changed a notification." },
      ] }]);
      const result = requests[1]?.input.at(-1);
      assert.ok(result && "type" in result && result.type === "function_call_output");
      assert.deepEqual(JSON.parse(result.output), { day, total: 2, rows: [
        { label, at, run },
        { label: "Changed a notification", at: `${day}T11:52:00.000Z`, run: null },
      ] });
      assert.equal(proposalStarts + sessionStarts, 0);
    },
  }],
};
