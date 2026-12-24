import assert from "node:assert/strict";
import { it } from "vitest";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { assistantProposalMarks, chainRequest, startEffect } from "../../../src/backend/assistant/typed-proposals.js";
import type { AssistantReplyPart } from "../../../src/models/dashboard/assistant.js";

const line = (text: string): AssistantReplyPart => ({ kind: "text", runs: [{ kind: "plain", text }] });
const PROOF = line("UCPath shows T1234567 saved 10/12.");
const ANSWER = line("Reply yes to answer ‘Saved in UCPath’."), STEPS = line("Reply yes to approve these steps.");
const start = {}, answer = { reply: [PROOF, ANSWER] };

it.each([
  ["one answer", [answer], ANSWER],
  ["one start", [start], STEPS],
  ["an answer and a start", [answer, start], STEPS],
  ["a start and an answer", [start, answer], STEPS],
])("asks for everything a yes approves in a plan that waits with %s", (_, drafts, asked) => {
  assert.deepEqual(chainRequest(drafts), asked);
});

const id = (tail: number) => `00000000-0000-4000-8000-${String(tail).padStart(12, "0")}`;
const title = (label: string, dryRun: boolean): AssistantReplyPart => ({ kind: "text", runs: [...(dryRun ? [{ kind: "plain" as const, text: "Dry run, saves nothing. " }] : []), { kind: "bold", text: label }] });
const SAVES = { label: "Saves", value: "Yes", line: "Runs for real and saves.", saves: true as const };
const READS = { label: "Saves", value: "Nothing", line: "Reads data and saves nothing." };
type Step = Parameters<typeof assistantProposalMarks>[0][number]["steps"][number];
function planOf(parts: AssistantReplyPart[], steps: Step[]) {
  const message = { id: id(1), role: "assistant", kind: "proposal", attachments: [],
    payload: { parts, recording: { kind: "reply", acceptedMessageId: id(3) } } };
  const [mark] = assistantProposalMarks([{ messageId: id(1), lifecycle: { state: "open" }, steps, chain: true, saveDecision: false }],
    [message] as unknown as Parameters<typeof assistantProposalMarks>[1]);
  return mark.plan;
}

it("places the values of each step on its own title and asks for a save when one step saves", () => {
  const reads: Step = { label: "Start Person Lookup", dryRun: false, facts: [READS] }, saves: Step = { label: "Start Separations", dryRun: false, facts: [SAVES] };
  const parts = [title(reads.label, false), line(READS.line), title(saves.label, false), line(SAVES.line), STEPS];
  assert.deepEqual(planOf(parts, [reads, saves]), { steps: [{ ...reads, at: 0 }, { ...saves, at: 2 }], ask: "Reply yes to start and save." });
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
