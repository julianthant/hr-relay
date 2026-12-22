import assert from "node:assert/strict";
import { it } from "vitest";
import { AssistantWorkflowFactSchema } from "../../../../../src/backend/assistant/plugins/workflows/facts.js";
import { helpTopics } from "../../../../../src/backend/assistant/plugins/workflows/help-corpus.js";
import { searchHelp } from "../../../../../src/backend/assistant/plugins/workflows/help-search.js";

const check = AssistantWorkflowFactSchema.parse({
  id: "ucpath-check", label: "Check in UCPath", summary: "Read job status and termination date.", category: "search",
  input: null, start: "live-read", steps: [{ label: "Read current job row", description: null }], omittableSteps: [], rerun: "unavailable",
});

it.each([
  ["where can I change my assistant shortcut", "Settings → Keyboard"],
  ["ASSISTANT_USAGE_LIMIT", "Settings → General → Assistant"],
  ["PREFLIGHT_TIMEOUT", "Relay → Readiness checks"],
  ["What does PREFLIGHT_TIMEOUT mean?", "Relay → Readiness checks"],
  ["A readiness check took too long. Check again.", "Relay → Readiness checks"],
  ["preflight", "Run dialog → Checks"],
  ["unknown write", "Queue → Run → Logs → Decision"],
  ["what is a dry run", "Run dialog → Start → Dry run"],
  ["ocr records", "Queue → Run → Logs → More actions → Records"],
  ["search across dates", "Dashboard → Workspace rail → Search"],
  ["sessions console", "Dashboard → Workspace rail → Sessions console"],
  ["spreadsheets library", "Settings → Spreadsheets"],
  ["explorer field sources", "Settings → Explorer"],
  ["analytics typical time", "Settings → Analytics"],
  ["chatgpt account", "Settings → General → Assistant"],
  ["full access approval", "Assistant composer → Approval"],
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

it("asks when a query names two known error codes and refuses unknown code labels", () => {
  const pair = searchHelp("PREFLIGHT_TIMEOUT or ASSISTANT_USAGE_LIMIT", []);
  assert.equal(pair.status, "ambiguous");
  assert.equal(pair.matches.length, 2);
  for (const unknown of ["PREFLIGHT_NOT_A_REAL_CODE", "ASSISTANT_MADE_UP", "UNKNOWN_CODE_LABEL"]) {
    const result = searchHelp(`What does ${unknown} mean?`, [check]);
    assert.equal(result.status, "missing");
    assert.deepEqual(result.matches, []);
  }
});

it("keeps help text accurate to rendered labels and free of unshipped branch features", () => {
  const all = helpTopics.map(topic => `${topic.title} | ${topic.source} | ${topic.detail}`).join("\n");
  assert.doesNotMatch(all, /dashboard header|served day's sessions|provider choice|References \| Records/iu);
  const ocr = helpTopics.find(topic => topic.title === "OCR Records");
  assert.ok(ocr?.detail.includes("More actions") && ocr.detail.includes("Other runs have no Records entry."));
  const sessions = helpTopics.find(topic => topic.title === "Sessions");
  assert.ok(sessions?.detail.includes("Sessions console") && sessions.detail.includes("browser workers"));
  const approval = helpTopics.find(topic => topic.title === "Action approval");
  assert.ok(approval?.detail.includes("Ask before every action") && approval.detail.includes("Settings → General → Assistant"));
});

it.each(["[[E1.g1]] [redacted email]", "private-synthetic-record", "hidden-child-workflow", "../../private/runtime.json"])(
  "does not resolve or echo unsupported help input %s", query => {
    const result = searchHelp(query, [check]);
    assert.equal(result.status, "missing");
    assert.deepEqual(result.matches, []);
    assert.equal(JSON.stringify(result).includes(query), false);
  },
);
