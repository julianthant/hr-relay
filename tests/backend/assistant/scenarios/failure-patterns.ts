import assert from "node:assert/strict";
import { failurePatternResult } from "../../../../src/backend/runs/queries/failure-patterns.js";
import { operatorFailureSentence } from "../../../../src/models/failures/error-catalog.js";
import type { AssistantScenario } from "../../../support/helpers/assistant-scenario.js";

const runId = "00000000-0000-4000-8000-000000000021";
const day = "2026-10-11", workflow = "separations", code = "UNEXPECTED_PAGE_STATE";
const reason = operatorFailureSentence(code);
const group = { workflow, workflowLabel: "Separations", step: "Submit termination", code, count: 1, dryRun: false };
const call = (range: "today" | 7) => ({ tool: "report_failure_patterns", args: { workflow, range } });

export const failurePatterns: AssistantScenario = {
  name: "Assistant reports failures with example links when asked",
  budget: { largestRequest: 5826, total: 33986 },
  activity: { earlierRefusals: 0 },
  async failurePatterns(input) {
    assert.equal(input.workflow, workflow);
    return input.range === 7
      ? failurePatternResult.parse({ groups: [{ ...group, runs: [{ runId, day, number: 21, version: 5 }] }], live: 1, dry: 0, more: false })
      : { groups: [], live: 0, dry: 0, more: false };
  },
  turns: [{
    message: "Why are Separations failing this week?",
    provider: [call(7), "The report has one example: [[R1.g1]]."],
    check({ envelope, requests, proposalStarts, sessionStarts }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
      const [header, list] = envelope.result.reply.parts;
      assert.equal(header?.kind, "text");
      assert.ok(list?.kind === "bullets");
      assert.deepEqual(list.items, [[{ kind: "bold", text: "Submit termination" },
        { kind: "plain", text: ` · ${reason} · 1 run — ` },
        { kind: "link", label: "Run 21", target: { kind: "run", runId, day, section: "failure" } }]]);
      const output = requests[1]?.input.at(-1);
      assert.ok(output && "type" in output && output.type === "function_call_output");
      assert.deepEqual(JSON.parse(output.output), { groups: [{ ...group, reason, runs: ["[[R1.g1]]"] }], live: 1, dry: 0, more: false });
      assert.ok(requests.every(request => !JSON.stringify(request).includes(runId)));
      assert.equal(requests[0]?.tools[0]?.tools.length, 21);
      assert.equal(proposalStarts + sessionStarts, 0);
    },
  }, {
    message: "Any failures in Separations today?",
    provider: [call("today"), "No failures were reported."],
    check({ envelope, requests, proposalStarts, sessionStarts }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
      assert.deepEqual(envelope.result.reply.parts, [{ kind: "text", runs: [{ kind: "plain", text: "Nothing failed today." }] }]);
      assert.equal(requests.length, 2);
      assert.equal(proposalStarts + sessionStarts, 0);
    },
  }, {
    message: "Why are Separations failing this week?",
    provider: [call(7), { tool: "propose_run_action", args: { run: "[[R1.g1]]", action: "cancel", check: null } }],
    check({ envelope, proposalStarts, sessionStarts }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "no-reply");
      assert.equal(envelope.result.reason, "ASSISTANT_INVALID");
      assert.equal(proposalStarts + sessionStarts, 0);
    },
  }],
};
