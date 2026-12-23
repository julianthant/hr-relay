import assert from "node:assert/strict";
import { it } from "vitest";
import { lastAnswer, turnTime, turnViews } from "../../../../src/dashboard/surfaces/assistant/assistant-turns-model.js";
import type { AssistantMessage } from "../../../../src/dashboard/surfaces/assistant/assistant-model.js";
import { AssistantReplyPartsSchema } from "../../../../src/models/dashboard/assistant.js";

const RUN = "00000000-0000-4000-8000-000000000021";
const NOW = new Date(2026, 11, 22, 12, 0, 0);
const at = (hour: number, minute = 0, day = 22) => new Date(2026, 11, day, hour, minute).toISOString();
const say = (text: string) => ({ kind: "text", runs: [{ kind: "plain", text }] });
const session = { kind: "session", runId: RUN, label: "Sample, Avery", meta: "Person Lookup" };
const asked = (time?: string, id = "ask"): AssistantMessage => ({ id, role: "operator", text: "Look up Avery Sample.", at: time });
const reply = (parts: unknown[], extra: Partial<AssistantMessage> = {}): AssistantMessage =>
  ({ id: "reply", role: "assistant", text: "", parts: AssistantReplyPartsSchema.parse(parts), ...extra });
const ANSWER = [say("I am looking them up."), session, say("Avery works in Housing.")];

it("keeps every reply with the message it answers", () => {
  const first = reply(ANSWER), finished: AssistantMessage = { id: "watch", role: "assistant", text: "Avery Sample is done." };
  const opening: AssistantMessage = { id: "opening", role: "assistant", text: "Saved chat." }, second = asked(undefined, "second");
  assert.deepEqual(turnViews([opening, asked(), first, finished, second], NOW).map(({ key, replies }) => [key, replies]),
    [["opening", [opening]], ["ask", [first, finished]], ["second", []]]);
});

it("marks a new day and a long break, not every message", () => {
  const turns = turnViews([asked(at(9, 0, 20), "a"), asked(at(9, 20, 20), "b"), asked(at(11, 0, 20), "c"), asked(at(8), "d"), asked(at(8, 5), "e"), asked(undefined, "f")], NOW);
  assert.deepEqual(turns.map(({ key, startedAt }) => [key, startedAt !== undefined]), [["a", true], ["b", false], ["c", true], ["d", true], ["e", false], ["f", false]]);
  assert.equal(turnViews([asked(at(9))], NOW)[0].startedAt, undefined);
  assert.match(turnTime(at(8, 33, 15)), /^Tue, Dec 15 at 8:33\sAM$/u);
});

it("offers only a finished answer for Copy", () => {
  assert.equal(lastAnswer([asked(), reply(ANSWER)]), "Avery works in Housing.");
  assert.equal(lastAnswer([asked()]), undefined);
  assert.equal(lastAnswer([reply([session])]), undefined);
  assert.equal(lastAnswer([reply([say("Failed.")], { code: "ASSISTANT_RESPONSE_FAILED" })]), undefined);
  assert.equal(lastAnswer([reply([say("Reply yes to save.")], { proposal: { from: 0, state: "open" } })]), undefined);
});
