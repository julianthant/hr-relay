import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "vitest";
import { NEUTRAL_PERSON_PREFERENCES } from "../../../../../src/models/config/person-preferences.js";
import { ASSISTANT_MODEL_COMMAND } from "../../../../../src/models/dashboard/assistant.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { DECISION_CATALOG, MARK_READ_BACK_FAILED, SAVED_STAYS_PARKED_HINT } from "../../../../../src/backend/runs/decisions/decision-catalog.js";
import { parkedWriteDecision } from "../../../../../src/backend/runs/queries/run-detail/parked-write-decision.js";
import { AssistantWorkflowFactSchema } from "../../../../../src/backend/assistant/plugins/workflows/facts.js";
import { helpTopics } from "../../../../../src/backend/assistant/plugins/workflows/help-corpus.js";
import { searchHelp } from "../../../../../src/backend/assistant/plugins/workflows/help-search.js";
import { SHORTCUT_ACTIONS } from "../../../../../src/dashboard/surfaces/settings/navigation/keyboard-preferences-model.js";
import { ASSISTANT_APPROVALS } from "../../../../../src/dashboard/surfaces/shell/composer-model.js";

const check = AssistantWorkflowFactSchema.parse({
  id: "ucpath-check", label: "Check in UCPath", summary: "Read job status and termination date.", category: "search",
  input: null, start: "live-read", steps: [{ label: "Read current job row", description: null }], omittableSteps: [], rerun: "unavailable",
});
const workStudy = AssistantWorkflowFactSchema.parse({
  id: "work-study", label: "Work-Study", summary: "File work-study appointments from the roster.", category: "hire",
  input: null, start: "dashboard-input", steps: [{ label: "Read roster", description: null }], omittableSteps: [], rerun: "unavailable",
});

it.each([
  ["where can I change my assistant shortcut", "Settings → Keyboard"],
  ["ASSISTANT_USAGE_LIMIT", "Settings → General → Assistant"],
  ["PREFLIGHT_TIMEOUT", "Relay → Readiness checks"],
  ["PREFLIGHT_TIMEOUT or preflight_timeout", "Relay → Readiness checks"],
  ["preflight_timeout", "Relay → Readiness checks"],
  ["What does PREFLIGHT_TIMEOUT mean?", "Relay → Readiness checks"],
  ["A readiness check took too long. Check again.", "Relay → Readiness checks"],
  ["preflight", "Run dialog → Checks"],
  ["unknown write", "Queue → Run → Logs → Decision"],
  ["what is a dry run", "Run dialog → Start → Dry run"],
  ["dry-run", "Run dialog → Start → Dry run"],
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

it.each([
  ["dry-run-mode", "Dry run"],
  ["re-run-checks", "Run checks"],
  ["work-study-workflow", "Work-Study"],
  ["emergency-contact-form", "Emergency Contact"],
  ["person-lookup-run", "Person Lookup"],
  ["ucpath-check-workflow", "Check in UCPath"],
])("finds the known topic or served workflow in %s", (query, title) => {
  const facts = [check, workStudy, ...[["emergency-contact", "Emergency Contact"], ["person-lookup", "Person Lookup"]].map(([id, label]) =>
    AssistantWorkflowFactSchema.parse({ ...check, id, label, summary: null, steps: [] }))];
  const result = searchHelp(query, facts);
  assert.equal(result.status, "found");
  assert.equal(result.matches[0]?.title, title);
});

it("asks about the context when two actions share a label", () => {
  const result = searchHelp("Check again", []);
  assert.equal(result.status, "ambiguous");
  assert.deepEqual(result.matches.map(match => match.title), ["Run checks", "Unknown write"]);
  assert.equal(result.question, "Do you mean Run checks or Unknown write?");
});

it("asks when a query names two known error codes, refuses unknown uppercase codes, and searches ordinary snake_case phrases", () => {
  const pair = searchHelp("PREFLIGHT_TIMEOUT or ASSISTANT_USAGE_LIMIT", []);
  assert.equal(pair.status, "ambiguous");
  assert.equal(pair.matches.length, 2);
  for (const unknown of ["PREFLIGHT_NOT_A_REAL_CODE", "ASSISTANT_MADE_UP", "UNKNOWN_CODE_LABEL"]) {
    const result = searchHelp(`What does ${unknown} mean?`, [check]);
    assert.equal(result.status, "missing");
    assert.deepEqual(result.matches, []);
  }
  const snake = searchHelp("work_study roster", [workStudy]);
  assert.equal(snake.status, "found");
  assert.equal(snake.matches[0]?.workflowId, "work-study");
  assert.equal(searchHelp("work-study", [workStudy]).matches[0]?.workflowId, "work-study");
});

function topic(title: string) {
  const found = helpTopics.find(entry => entry.title === title);
  assert.ok(found, title);
  return found;
}

const SURFACES = "src/dashboard/surfaces/";
it.each([
  ["Queue", "queue/queue-header.tsx", ["Options", "Date", "Today", "Group by", "Sort by", "Status", "Attention first"]],
  ["Run logs", "run-detail/logs/log-actions-menu.tsx", ["More actions"]],
  ["Run logs", "run-detail/run-view-model.ts", ["View logs", "View data"]],
  ["Start or rerun", "queue/queue-header.tsx", ["Start run"]],
  ["Start or rerun", "run-start/run-start.tsx", ["Rerun"]],
  ["Run checks", "run-start/run-checks.tsx", ["Checks", "Check again"]],
  ["Dry run", "run-start/run-start-sections.tsx", ["Dry run"]],
  ["Notifications", "notifications/notifications-popover.tsx", ["Notifications", "All", "Unread"]],
  ["Sessions", "sessions/session-rail-controls.tsx", ["Sessions console"]],
  ["Sessions", "sessions/add-workers.tsx", ["Add workers"]],
  ["Keyboard shortcuts", "settings/settings-model.ts", ["Keyboard", "Help"]],
  ["Keyboard shortcuts", "settings/navigation/settings-keyboard.tsx", ["Send shortcut"]],
  ["ChatGPT and model settings", "settings/settings-model.ts", ["General"]],
  ["ChatGPT and model settings", "settings/general/chatgpt-account.tsx", ["Connection", "Subscription", "API key"]],
  ["Action approval", "settings/general/hub-preferences.tsx", ["Full access"]],
  ["Credentials", "settings/settings-model.ts", ["Account"]],
  ["Settings search", "settings/settings-model.ts", ["Workspace", "Data", "Help"]],
  ["Spreadsheets library", "settings/settings-model.ts", ["Spreadsheets"]],
  ["Records", "settings/settings-model.ts", ["Records"]],
  ["Explorer", "settings/settings-model.ts", ["Explorer"]],
  ["Analytics", "settings/settings-model.ts", ["Analytics"]],
] as const)("quotes %s labels that %s still renders", (title, file, labels) => {
  const rendered = readFileSync(`${SURFACES}${file}`, "utf8");
  const { detail } = topic(title);
  for (const label of labels) {
    assert.ok(detail.includes(label), `help for ${title} quotes ${label}`);
    const literal = new RegExp(String.raw`"${label}"|'${label}'|>(?:\r?\n[ \t]*)?${label}(?:\r?\n[ \t]*)?<`, "u");
    assert.match(rendered, literal, `${file} renders ${label}`);
  }
});

it("quotes the served write decisions, approvals, shortcuts and catalog text", () => {
  const parked = { taskId: "ucpath/create-termination", parkedCode: "unknown", readBack: false, acceptsTransactionId: true };
  const { detail: write } = topic("Unknown write");
  const again = DECISION_CATALOG["write-unknown"].options.find(option => option.id === "check-again");
  assert.ok(again);
  const quoted = [parkedWriteDecision(parked, []).title, DECISION_CATALOG["write-unknown"].title, again.label, MARK_READ_BACK_FAILED.label, SAVED_STAYS_PARKED_HINT];
  for (const label of quoted) assert.ok(write.includes(label), label);
  assert.match(parkedWriteDecision({ ...parked, readBack: true }, []).title, /read-back failed/u);
  for (const [id, prefix] of [["saved", "Saved"], ["not-saved", "Not saved"]] as const) {
    assert.ok(write.includes(`the ${prefix} choice`));
    assert.ok(DECISION_CATALOG["write-unknown"].options.find(option => option.id === id)?.label.startsWith(prefix));
  }
  const approval = topic("Action approval").detail;
  for (const { label } of Object.values(ASSISTANT_APPROVALS)) assert.ok(approval.includes(label), label);
  const keyboard = topic("Keyboard shortcuts").detail, { bindings } = NEUTRAL_PERSON_PREFERENCES.shortcuts;
  for (const { id, title } of SHORTCUT_ACTIONS.filter(action => ["assistant", "search", "start"].includes(action.id))) {
    assert.ok(keyboard.includes(id === "search" || id === "start" ? `${title} (${bindings[id][0]})` : title), title);
  }
  assert.ok(topic("ChatGPT and model settings").detail.includes(ASSISTANT_MODEL_COMMAND));
  assert.equal(topic("Stale Assistant context").detail, ERROR_CATALOG.ASSISTANT_CONTEXT_STALE.text);
});

it("places Checks on the Start stage and says where Assistant is hidden", () => {
  assert.ok(topic("Run checks").detail.startsWith("Checks appears on the Start stage of the"));
  for (const title of ["Records", "Explorer", "Analytics"]) assert.ok(topic(title).detail.endsWith(`Assistant is hidden when ${title} is opened from Settings or Search.`));
  assert.doesNotMatch(helpTopics.map(entry => `${entry.source} ${entry.detail}`).join("\n"), /dashboard header|served day's sessions|provider choice|References \| Records/iu);
});

it("says a selected run opens on Data and Today is picked in the calendar", () => {
  assert.match(topic("Queue").detail, /pick a day in the calendar\. To return to Today, pick the current day there\./u);
  assert.match(topic("Queue").detail, /Select a row to open its run\./u);
  assert.match(topic("Run logs").detail, /^Select a run in Queue\. It opens on Data/u);
  assert.match(topic("Run logs").detail, /opens on Logs instead when a decision is waiting, when a link names a step or when it has only a dry run preview\./u);
});

it.each(["[[E1.g1]] [redacted email]", "private-synthetic-record", "hidden-child-workflow", "../../private/runtime.json"])(
  "does not resolve or echo unsupported help input %s", query => {
    const result = searchHelp(query, [check]);
    assert.equal(result.status, "missing");
    assert.deepEqual(result.matches, []);
    assert.equal(JSON.stringify(result).includes(query), false);
  },
);
