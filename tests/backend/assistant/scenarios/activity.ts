import assert from "node:assert/strict";
import { AssistantActivityToolOutputSchema } from "../../../../src/backend/assistant/plugins/activity/index.js";
import { SCENARIO_PERSON, assertScenarioBudget, type AssistantScenario } from "../../../support/helpers/assistant-scenario.js";

const day = "2026-10-12", at = `${day}T12:00:00.000Z`;
const proposed = "Proposed: Start Person Lookup", approved = "Approved: Start Person Lookup";
const run = "[[R1.g1]]";
// The merged navigation tool adds 2,109 bytes per request to the existing Activity budgets.
const navigationTokens = 528;
const prepare: AssistantScenario["turns"][number] = {
  message: `Prepare a Lookup for ${SCENARIO_PERSON.eid}.`,
  provider: [{ tool: "propose_workflow_start", args: { workflow: "person-lookup", entries: ["[[E1.g1]]"], dryRun: false } }, "Lookup is ready for review."],
  check({ envelope, activity, proposalStarts }) {
    assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
    assert.ok(envelope.result.reply.parts.some(part => part.kind === "bullets"));
    assert.equal(proposalStarts, 0);
    assert.deepEqual(activity?.().rows.filter(row => row.label.startsWith("Proposed:")).map(({ label, at }) => ({ label, at })), [{ label: proposed, at }]);
  },
};
const confirm: AssistantScenario["turns"][number] = {
  message: "Yes",
  provider: [],
  check({ envelope, activity, proposalStarts }) {
    assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
    const session = envelope.result.reply.parts.find(part => part.kind === "session");
    assert.ok(session);
    assert.equal(proposalStarts, 1);
    const row = activity?.().rows.find(row => row.label === approved);
    assert.equal(row?.at, at);
    assert.deepEqual(row?.target, { kind: "run", runId: session.runId, day, section: "logs" });
  },
};
const list = (offset: number | null) => ({ tool: "list_today_activity", args: { offset } });
const activityRows = [{ label: approved, at, run }, { label: proposed, at, run: null }];
const counts = [{ action: "start-run", status: "approved", count: 1 }, { action: "start-run", status: "proposed", count: 1 }];

function outputAt(requests: Parameters<AssistantScenario["turns"][number]["check"]>[0]["requests"], index: number) {
  const result = requests[index]?.input.at(-1);
  assert.ok(result && "type" in result && result.type === "function_call_output");
  return AssistantActivityToolOutputSchema.parse(JSON.parse(result.output));
}

export const activity: AssistantScenario = {
  name: "What did you do today?",
  budget: { largestRequest: 4792 + navigationTokens, total: 19092 + 4 * navigationTokens },
  activity: { earlierRefusals: 0 },
  turns: [prepare, confirm, {
    message: "What did you do today?",
    provider: [list(null), `${proposed}. ${approved} (${run}).`],
    check({ envelope, requests, measurement, proposalStarts, sessionStarts }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
      assert.equal(requests[0]?.tools[0]?.tools.length, 20);
      assert.deepEqual(envelope.result.reply.parts, [{ kind: "text", runs: [
        { kind: "plain", text: `${proposed}. ${approved} (` }, { kind: "value", value: `Run on ${day}` }, { kind: "plain", text: ")." },
      ] }]);
      const output = outputAt(requests, 1);
      assert.deepEqual({ ...output, rows: output.rows.sort((a, b) => a.label.localeCompare(b.label)) },
        { day, total: 2, nextOffset: null, counts, rows: activityRows });
      assert.equal(proposalStarts, 1);
      assert.equal(sessionStarts, 0);
      assertScenarioBudget("Activity question and answer", { largestRequest: 4792 + navigationTokens, total: 9433 + 2 * navigationTokens }, measurement);
    },
  }],
};

export const busyActivity: AssistantScenario = {
  name: "Activity summarizes a 141-row Pacific day and leaves room to answer",
  budget: { largestRequest: 6461 + navigationTokens, total: 31907 + 6 * navigationTokens },
  activity: { earlierRefusals: 139 },
  turns: [prepare, confirm, {
    message: "What did you do today? Show me more of the latest actions too.",
    provider: [list(null), list(20), list(40), `One Lookup start was proposed and approved (${run}), and 139 requests were refused.`],
    check({ envelope, requests }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
      assert.equal(envelope.result.reply.usage.callCount, 4);
      const first = outputAt(requests, 1), second = outputAt(requests, 2), third = outputAt(requests, 3);
      assert.equal(first.total, 141);
      assert.deepEqual(first.counts, [{ action: "request", status: "refused", count: 139 }, ...counts]);
      assert.equal(first.nextOffset, 20);
      assert.equal(second.nextOffset, 40);
      assert.equal(third.nextOffset, null);
      assert.equal(second.counts, null);
      assert.equal(third.counts, null);
      assert.deepEqual([first.rows.length, second.rows.length, third.rows.length], [20, 20, 20]);
      assert.deepEqual([first.rows[2]?.at, second.rows[0]?.at, third.rows[0]?.at],
        [`${day}T11:52:18.000Z`, `${day}T11:52:00.000Z`, `${day}T11:51:40.000Z`]);
    },
  }],
};
