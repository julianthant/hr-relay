import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { it } from "vitest";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { assistantProposalMarks, assistantProposalParts, chainRequest, proposalStep, startEffect } from "../../../src/backend/assistant/typed-proposals.js";
import { AssistantProposalOperationSchema, type AssistantReplyPart } from "../../../src/models/dashboard/assistant.js";

const line = (text: string): AssistantReplyPart => ({ kind: "text", runs: [{ kind: "plain", text }] });
const PROOF = line("UCPath shows T1234567 saved 10/12.");
const ANSWER = line("Reply yes to answer ‘Saved in UCPath’."), STEPS = line("Reply yes to approve these steps.");
const SAVE_STEPS = line("Reply yes to approve these steps and save.");
const SAVES = { label: "Saves", value: "Yes", line: "Runs for real and saves.", saves: true as const };
const READS = { label: "Saves", value: "Nothing", line: "Reads data and saves nothing." };
const ACTS = { label: "Changes", value: "This run in the queue", line: "Changes only this run in the queue." };
const start = {}, answer = { reply: [PROOF, ANSWER] };

it.each([
  ["one answer", [answer], ANSWER],
  ["one start", [start], STEPS],
  ["an answer and a start", [answer, start], STEPS],
  ["a start and an answer", [start, answer], STEPS],
])("asks for everything a yes approves in a plan that waits with %s", (_, drafts, asked) => {
  assert.deepEqual(chainRequest(drafts), asked);
});

it.each([
  ["one start that saves", [{ effect: SAVES }]],
  ["an answer and a start that saves", [answer, { effect: SAVES }]],
  ["a start that saves and a lookup", [{ effect: SAVES }, { effect: READS }]],
])("says that a yes saves in a plan that waits with %s", (_, drafts) => {
  assert.deepEqual(chainRequest(drafts), SAVE_STEPS);
});

const id = (tail: number) => `00000000-0000-4000-8000-${String(tail).padStart(12, "0")}`;
const title = (label: string, dryRun: boolean): AssistantReplyPart => ({ kind: "text", runs: [...(dryRun ? [{ kind: "plain" as const, text: "Dry run, saves nothing. " }] : []), { kind: "bold", text: label }] });
type Step = Parameters<typeof assistantProposalMarks>[0][number]["steps"][number];
function planOf(parts: readonly AssistantReplyPart[], steps: Step[], { chain = true, rowCount = 1 } = {}) {
  const message = { id: id(1), role: "assistant", kind: "proposal", attachments: [],
    payload: { parts, recording: { kind: "reply", acceptedMessageId: id(3) } } };
  const [mark] = assistantProposalMarks([{ messageId: id(1), lifecycle: { state: "open" }, steps, chain, saveDecision: false, rowCount }],
    [message] as unknown as Parameters<typeof assistantProposalMarks>[1]);
  return mark.plan;
}

it("places the values of each step on its own title and asks for a save when one step saves", () => {
  const reads: Step = { label: "Start Person Lookup", dryRun: false, facts: [READS] }, saves: Step = { label: "Start Separations", dryRun: false, facts: [SAVES] };
  const parts = [title(reads.label, false), line(READS.line), title(saves.label, false), line(SAVES.line), SAVE_STEPS];
  assert.deepEqual(planOf(parts, [reads, saves]), { steps: [{ ...reads, at: 0 }, { ...saves, at: 2 }], ask: "Reply yes to approve these steps and save." });
});

it("never puts values on a title whose own lines do not say them", () => {
  const saves: Step = { label: "Start Separations", dryRun: false, facts: [SAVES] };
  const parts = [title(saves.label, false), line("Every row was skipped."), title(saves.label, false), line(SAVES.line), STEPS];
  assert.deepEqual(planOf(parts, [saves])?.steps.map(({ at }) => at), [2]);
  assert.equal(planOf(parts.slice(0, 2), [saves]), undefined);
});

it("serves an older proposal without values and leaves its own request in place", () => {
  const older: Step = { label: "Start Separations", dryRun: true };
  assert.deepEqual(planOf([title(older.label, true), line("Stops before the commit."), STEPS], [older]), { steps: [{ ...older, at: 0 }] });
});

it("names the step a dry run stops before from the descriptor, and none for a live read", () => {
  const effect = (id: string) => startEffect(DESCRIPTORS.find(candidate => candidate.id === id) ?? assert.fail(id), true);
  assert.deepEqual(effect("separations"), { label: "Saves", value: "Nothing", line: "Stops before the commit: Clear Pending Terminations." });
  assert.deepEqual(effect("person-lookup"), { label: "Saves", value: "Nothing", line: "Stops before the commit." });
});

type Draft = Parameters<typeof assistantProposalParts>[0];
const operation = AssistantProposalOperationSchema.parse({ kind: "workflow-start", workflowId: "separations", submission: { documentNumber: "4510" }, reviewed: "a".repeat(64) });
const row = { title: "4510", display: { kind: "document" as const, documentNumber: "4510" }, operation };
const HIDDEN: NonNullable<Draft["options"]> = { browserMode: "headless", captureBrowserScreenshots: false, priority: "interactive" };
const draftOf = (over: Partial<Draft>): Draft => ({ label: "Start Separations", dryRun: false, options: HIDDEN, effect: SAVES, rows: [row], ...over });
const REVIEW = { filesToOnbase: true, roster: ["New hires fall.xlsx", "People"] };

it.each<{ name: string; draft: Partial<Draft>; label: string; value: string; said: string }>([
  { name: "a hidden browser", draft: { options: { ...HIDDEN, browserMode: "headless" } }, label: "Browser", value: "Hidden", said: "Runs in a hidden browser, screenshots off." },
  { name: "a visible browser", draft: { options: { ...HIDDEN, browserMode: "headed" } }, label: "Browser", value: "Visible", said: "Runs in a visible browser, screenshots off." },
  { name: "screenshots off", draft: { options: { ...HIDDEN, captureBrowserScreenshots: false } }, label: "Screenshots", value: "Off", said: "Runs in a hidden browser, screenshots off." },
  { name: "screenshots on", draft: { options: { ...HIDDEN, captureBrowserScreenshots: true } }, label: "Screenshots", value: "On", said: "Runs in a hidden browser, screenshots on." },
  { name: "a filing", draft: { pdfReview: REVIEW }, label: "OnBase filing", value: "On", said: "File to OnBase." },
  { name: "no filing", draft: { pdfReview: { ...REVIEW, filesToOnbase: false } }, label: "OnBase filing", value: "Off", said: "Skip OnBase filing." },
  { name: "a filing a dry run leaves out", draft: { dryRun: true, pdfReview: REVIEW }, label: "OnBase filing", value: "Not in a dry run",
    said: "OnBase filing selected. This dry run will not file to OnBase." },
  { name: "the roster", draft: { pdfReview: REVIEW }, label: "Roster", value: "New hires fall.xlsx, People", said: "Roster · New hires fall.xlsx, People" },
])("shows $name as the value of the sentence it replaces", ({ draft, label, value, said }) => {
  const asked = draftOf(draft);
  assert.deepEqual(proposalStep(asked).facts?.filter(fact => fact.label === label), [{ label, value, line: said }]);
  assert.ok(assistantProposalParts(asked).some(part => isDeepStrictEqual(part, line(said))));
});

it.each<{ name: string; draft: Partial<Draft>; ask: string }>([
  { name: "a dry run", draft: { dryRun: true, effect: { ...READS, line: "Stops before the commit." } }, ask: "Reply yes to start." },
  { name: "a lookup", draft: { effect: READS }, ask: "Reply yes to start." },
  { name: "a run that saves", draft: {}, ask: "Reply yes to start and save." },
  { name: "a PDF run that saves", draft: { pdfReview: REVIEW }, ask: "Reply yes to start and save." },
  { name: "a run action", draft: { label: "Pause Separations", options: null, effect: ACTS }, ask: "Reply yes to make this change." },
])("asks in short for $name only while the message ends with Relay's own request", ({ draft, ask }) => {
  for (const rows of [[row], [row, row]]) {
    const asked = draftOf({ ...draft, rows }), parts = assistantProposalParts(asked), step = proposalStep(asked), single = { chain: false, rowCount: rows.length };
    assert.deepEqual(planOf(parts, [step], single), { steps: [{ ...step, at: 0 }], ask });
    assert.deepEqual(planOf([...parts.slice(0, -1), line("Reply yes, but read this first.")], [step], single), { steps: [{ ...step, at: 0 }] });
  }
});

it.each([
  { name: "two lookups", effects: [READS, READS], request: STEPS, ask: "Reply yes to start." },
  { name: "a lookup and a run action", effects: [READS, ACTS], request: STEPS, ask: "Reply yes to start." },
  { name: "a run action and a start that saves", effects: [ACTS, SAVES], request: SAVE_STEPS, ask: "Reply yes to approve these steps and save." },
])("asks once for a plan of $name", ({ effects, request, ask }) => {
  const steps = effects.map((fact, index): Step => ({ label: `Step ${String(index + 1)}`, dryRun: false, facts: [fact] }));
  const parts = steps.flatMap((step, index) => [title(step.label, false), line(effects[index].line)]);
  assert.equal(planOf([...parts, request], steps)?.ask, ask);
  assert.equal(planOf([...parts, line("Reply yes to approve something else.")], steps)?.ask, undefined);
});
