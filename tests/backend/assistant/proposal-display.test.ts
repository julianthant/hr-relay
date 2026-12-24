import assert from "node:assert/strict";
import { it } from "vitest";
import { chainRequest } from "../../../src/backend/assistant/proposal-display.js";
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
