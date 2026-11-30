import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { AssistantToolRefusal } from "../../../../../src/backend/assistant/plugins/plugin.js";
import { watcherPlugin } from "../../../../../src/backend/assistant/plugins/watcher/index.js";
import { createAssistantReferenceTable } from "../../../../../src/backend/assistant/references.js";
import { AssistantAcceptedTurnSchema, type AssistantReplyPart } from "../../../../../src/models/dashboard/assistant.js";

const conversationId = randomUUID(), runId = randomUUID();
const acceptedTurn = AssistantAcceptedTurnSchema.parse({ conversationId, messageId: randomUUID(), profileId: randomUUID(),
  epoch: 1, acceptedAt: "2026-11-28T18:00:00.000Z", ordinal: 1, acceptedRevision: 2, proposalAnswer: null });

function fixture(operatorText: string) {
  const change = vi.fn((): AssistantReplyPart => ({ kind: "text", runs: [{ kind: "plain", text: "Watch changed." }] }));
  const [tool] = watcherPlugin({ change }).tools;
  assert.ok(tool?.kind === "change");
  const references = createAssistantReferenceTable(1);
  const run = references.issue("R", runId, "selected run", runId, 1);
  const context = { references, signal: new AbortController().signal, actorId: "local-operator", conversationId, operatorText,
    assertCurrent() {}, assertRetainedCurrent() {}, acceptedTurn, editReads: new Map<string, string>() };
  return { change, prepare: (action: string, target: string) => tool.change({ run, action, target }, context) };
}

it.each([
  ["Tell me when this run started.", "add", "run"],
  ["Tell me when the batch finished.", "add", "batch"],
  ["Watch this run.", "add", "batch"],
  ["Watch this batch.", "add", "run"],
  ["Stop watching this run.", "remove", "batch"],
  ["Watch this run and this batch.", "add", "batch"],
  ["Watch batch #12.", "add", "batch"],
  ["Watch run #9007199254740993.", "add", "run"],
  ["Tell me when this run is done.", "remove", "run"],
])("refuses %s for %s %s", async (text, action, target) => {
  const { change, prepare } = fixture(text);
  await assert.rejects(prepare(action, target), error => error instanceof AssistantToolRefusal && error.code === "ASSISTANT_EDIT_REFUSED");
  assert.equal(change.mock.calls.length, 0);
});

it.each([
  ["Watch this run.", "add", "run", undefined],
  ["Tell me when the batch is done.", "add", "batch", undefined],
  ["Let me know when this run fails.", "add", "run", undefined],
  ["Stop watching this run.", "remove", "run", undefined],
  ["Watch run #12.", "add", "run", 12],
  ["Tell me when run 12 is done.", "add", "run", 12],
  ["Stop watching run #12.", "remove", "run", 12],
] as const)("admits %s for %s %s", async (text, action, target, number) => {
  const { change, prepare } = fixture(text);
  const settle = await prepare(action, target);
  assert.equal(change.mock.calls.length, 0);
  settle();
  assert.deepEqual(change.mock.calls, [[conversationId, runId, target, action, number]]);
});
