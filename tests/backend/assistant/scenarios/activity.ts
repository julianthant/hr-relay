import assert from "node:assert/strict";
import { AssistantActivityWireSchema } from "../../../../src/models/dashboard/assistant.js";
import type { AssistantScenario } from "../../../support/helpers/assistant-scenario.js";

const day = "2026-10-12", runId = "11111111-1111-4111-8111-111111111111";
const pausedAt = `${day}T11:58:00.000Z`, startedAt = `${day}T11:52:00.000Z`;
const pauseLabel = "Approved: Pause Person Lookup", startLabel = "Started Person Lookup";
const run = "[[R1.g1]]";
const target = { kind: "run", runId, day, section: "logs" };
const rows = AssistantActivityWireSchema.parse({ day, rows: [
  { id: "22222222-2222-4222-8222-222222222222", label: pauseLabel, at: pausedAt, target },
  { id: runId, label: startLabel, at: startedAt, target },
] });

export const activity: AssistantScenario = {
  name: "What did you do today?",
  budget: { largestRequest: 4750, total: 9364 },
  readActivity: () => rows,
  turns: [{
    message: "What did you do today?",
    provider: [{ tool: "list_today_activity", args: { offset: null } }, `${pauseLabel} (${run}). ${startLabel} (${run}).`],
    check({ envelope, requests, proposalStarts, sessionStarts }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
      assert.equal(requests[0]?.tools[0]?.tools.length, 19);
      assert.deepEqual(envelope.result.reply.parts, [{ kind: "text", runs: [
        { kind: "plain", text: `${pauseLabel} (` }, { kind: "value", value: `Run on ${day}` },
        { kind: "plain", text: `). ${startLabel} (` }, { kind: "value", value: `Run on ${day}` }, { kind: "plain", text: ")." },
      ] }]);
      const result = requests[1]?.input.at(-1);
      assert.ok(result && "type" in result && result.type === "function_call_output");
      assert.deepEqual(JSON.parse(result.output), { day, total: 2, nextOffset: null, rows: [
        { label: pauseLabel, at: pausedAt, run },
        { label: startLabel, at: startedAt, run },
      ] });
      assert.equal(proposalStarts + sessionStarts, 0);
    },
  }],
};
