import assert from "node:assert/strict";
import { it } from "vitest";
import { AssistantWorkflowFactSchema } from "../../../../../src/backend/assistant/plugins/workflows/facts.js";
import { searchHelp } from "../../../../../src/backend/assistant/plugins/workflows/help-search.js";

const check = AssistantWorkflowFactSchema.parse({
  id: "ucpath-check", label: "Check in UCPath", summary: "Read job status and termination date.", category: "search",
  input: null, start: "live-read", steps: [{ label: "Read current job row", description: null }], omittableSteps: [], rerun: "unavailable",
});

it.each([
  ["where can I change my assistant shortcut", "Settings → Keyboard"],
  ["ASSISTANT_USAGE_LIMIT", "Settings → General → ChatGPT account"],
  ["PREFLIGHT_TIMEOUT", "Relay → Readiness checks"],
  ["A readiness check took too long. Check again.", "Relay → Readiness checks"],
  ["preflight", "Run dialog → Checks"],
  ["unknown write", "Queue → Run → Logs → Decision"],
  ["what is a dry run", "Run dialog → Dry run"],
])("cites the applicable surface for %s", (query, source) => {
  const result = searchHelp(query, []);
  assert.equal(result.status, "found");
  assert.equal(result.matches[0]?.source, source);
});

it.each(["check ucpath", "read job status", "read current job row"])("uses only served workflow facts for %s", query => {
  const served = searchHelp(query, [check]);
  assert.equal(served.status, "found");
  assert.equal(served.matches[0]?.workflowId, check.id);
  assert.equal(served.matches[0]?.start, check.start);
  assert.ok(searchHelp(query, []).matches.every(match => match.workflowId === null && match.start === null));
});

it("asks about the context when two actions share a label", () => {
  const result = searchHelp("Check again", []);
  assert.equal(result.status, "ambiguous");
  assert.deepEqual(result.matches.map(match => match.title), ["Run checks", "Unknown write"]);
  assert.equal(result.question, "Do you mean Run checks or Unknown write?");
});

it.each(["[[E1.g1]] [redacted email]", "private-synthetic-record", "hidden-child-workflow", "../../private/runtime.json"])(
  "does not resolve or echo unsupported help input %s", query => {
    const result = searchHelp(query, [check]);
    assert.equal(result.status, "missing");
    assert.deepEqual(result.matches, []);
    assert.equal(JSON.stringify(result).includes(query), false);
  },
);
