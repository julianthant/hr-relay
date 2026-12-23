import assert from "node:assert/strict";
import { it } from "vitest";
import { lastAnswer, stepRows, stepsLabel, turnTime, turnViews } from "../../../../src/dashboard/surfaces/assistant/assistant-turns-model.js";
import type { AssistantMessage } from "../../../../src/dashboard/surfaces/assistant/assistant-model.js";
import { AssistantReplyPartsSchema, AssistantSessionViewSchema, type AssistantReplyPart, type AssistantSessionView } from "../../../../src/models/dashboard/assistant.js";

const RUN = "00000000-0000-4000-8000-000000000021", OTHER = "00000000-0000-4000-8000-000000000022";
const NOW = new Date(2026, 11, 22, 12, 0, 0);
const at = (hour: number, minute = 0, second = 0, day = 22) => new Date(2026, 11, day, hour, minute, second).toISOString();
const say = (text: string) => ({ kind: "text", runs: [{ kind: "plain", text }] });
const session = (runId = RUN) => ({ kind: "session", runId, label: "Sample, Avery", meta: "Person Lookup" });
const asked = (time?: string, id = "ask"): AssistantMessage => ({ id, role: "operator", text: "Look up Avery Sample.", at: time });
const reply = (parts: unknown[], time?: string, extra: Partial<AssistantMessage> = {}): AssistantMessage =>
  ({ id: "reply", role: "assistant", text: "", parts: AssistantReplyPartsSchema.parse(parts), at: time, ...extra });
const seen = (state: AssistantSessionView["state"], runId = RUN) =>
  new Map([[runId, AssistantSessionViewSchema.parse({ runId, rowRevision: 1, label: "Sample, Avery", meta: state, state, stop: null })]]);
const view = (messages: AssistantMessage[], sessions = seen("done"), active = false) => turnViews(messages, sessions, { active, now: NOW });
const kinds = (messages: readonly AssistantMessage[]) => messages.map(message => message.parts?.map(part => part.kind) ?? "text");
const STEPS = [say("I am looking them up."), session(), say("Avery works in Housing.")];

it("folds the steps under the measured time and keeps the last answer in view", () => {
  const [turn] = view([asked(at(9)), reply(STEPS, at(9, 1, 7))]);
  assert.equal(turn.worked, "1m 07s");
  assert.deepEqual(kinds(turn.earlier), [["text", "session"]]);
  assert.deepEqual(kinds(turn.shown), [["text"]]);
});

it("measures up to the message a finished run adds and shows that message", () => {
  const done: AssistantMessage = { id: "watch", role: "assistant", text: "Avery Sample is done.", at: at(9, 2), watchedRun: RUN };
  const [turn] = view([asked(at(9)), reply([say("Started."), session()], at(9, 0, 4)), done]);
  assert.equal(turn.worked, "2m 00s");
  assert.deepEqual(turn.shown, [done]);
});

it.each([
  { name: "the time is unknown", messages: [asked(), reply(STEPS, at(9, 1))] },
  { name: "the run still works", messages: [asked(at(9)), reply(STEPS, at(9, 1))], sessions: seen("running") },
  { name: "the server has not described the run", messages: [asked(at(9)), reply(STEPS, at(9, 1))], sessions: seen("done", OTHER) },
  { name: "the reply is still being prepared", messages: [asked(at(9)), reply(STEPS, at(9, 1))], active: true },
  { name: "there was no step", messages: [asked(at(9)), reply([say("Avery works in Housing.")], at(9, 1))] },
  { name: "nothing follows the steps", messages: [asked(at(9)), reply([say("Started."), session()], at(9, 1))] },
  { name: "the last message is about another run", messages: [asked(at(9)), reply(STEPS, at(9, 1)), { id: "watch", role: "assistant" as const, text: "Done.", at: at(11), watchedRun: OTHER }] },
])("claims no time and folds nothing when $name", ({ messages, sessions, active }) => {
  const [turn] = view(messages, sessions, active);
  assert.equal(turn.worked, undefined);
  assert.deepEqual(turn.earlier, []);
  assert.equal(turn.shown.length, messages.length - 1);
});

it("keeps an approval card out of the fold and moves its start with it", () => {
  const [turn] = view([asked(at(9)), reply([session(), say("Start Emergency Contact"), say("Reply yes to save.")], at(9, 1), { proposal: { from: 1, state: "open" } })]);
  assert.deepEqual(kinds(turn.shown), [["text", "text"]]);
  assert.equal(turn.shown[0].proposal?.from, 0);
});

it("marks a new day and a long break, not every message", () => {
  const turns = view([asked(at(9, 0, 0, 20), "a"), asked(at(9, 20, 0, 20), "b"), asked(at(11, 0, 0, 20), "c"), asked(at(8), "d"), asked(at(8, 5), "e"), asked(undefined, "f")]);
  assert.deepEqual(turns.map(({ key, startedAt }) => [key, startedAt !== undefined]), [["a", true], ["b", false], ["c", true], ["d", true], ["e", false], ["f", false]]);
  assert.equal(view([asked(at(9))])[0].startedAt, undefined);
  assert.match(turnTime(at(8, 33, 0, 15)), /^Tue, Dec 15 at 8:33\sAM$/u);
});

it("puts ended runs in a row together and counts each outcome", () => {
  const parts = AssistantReplyPartsSchema.parse([session(), session(OTHER)]) as Extract<AssistantReplyPart, { kind: "session" }>[];
  const sessions = new Map([...seen("done"), ...seen("failed", OTHER)]);
  assert.deepEqual(stepRows(parts, sessions), [{ kind: "steps", steps: parts }]);
  assert.equal(stepsLabel(parts, sessions), "1 run done, 1 failed");
  assert.deepEqual(stepRows(parts, seen("running")), parts);
});

it("offers only a finished answer for Copy", () => {
  assert.equal(lastAnswer([asked(), reply(STEPS)]), "Avery works in Housing.");
  assert.equal(lastAnswer([asked()]), undefined);
  assert.equal(lastAnswer([reply([session()])]), undefined);
  assert.equal(lastAnswer([reply([say("Failed.")], undefined, { code: "ASSISTANT_RESPONSE_FAILED" })]), undefined);
});
