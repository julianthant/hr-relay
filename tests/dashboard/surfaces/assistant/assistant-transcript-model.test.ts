import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { restoredState } from "../../../../src/dashboard/surfaces/assistant/assistant-transcript-model.js";
import { AssistantM1ConversationWireSchema } from "../../../../src/models/dashboard/assistant.js";
import { assistantM1HistoryFixture } from "../../../support/helpers/assistant-m1-history-fixture.js";

const T = "2026-11-09T12:00:00.000Z";
const usage = { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;

it("carries each served proposal state to its own reply and leaves an unmarked reply without one", () => {
  const storage = assistantM1HistoryFixture({ now: T, acceptedAt: T }), chat = storage.create();
  const reply = () => {
    const accepted = storage.history.accept({ ...storage.input(chat), proposalAnswer: null });
    if (accepted.state !== "accepted") assert.fail();
    const id = randomUUID(), parts = [{ kind: "text" as const, runs: [{ kind: "plain" as const, text: "Reply yes to start." }] }];
    assert.ok(storage.history.settle(accepted, { delivery: "answered", usage, reply: { id, kind: "answer", parts, modelText: "x" } }, T));
    return id;
  };
  const unmarked = reply(), marked = (["open", "answered", "superseded"] as const).map((state, from) => ({ messageId: reply(), from, state }));
  const view = AssistantM1ConversationWireSchema.parse({ ...storage.history.conversation(chat, T), sessions: [], proposals: marked });
  const shown = new Map(restoredState(view)?.messages.map(message => [message.id, message.proposal]));
  assert.equal(shown.get(unmarked), undefined);
  assert.deepEqual(marked.map(({ messageId }) => shown.get(messageId)), marked.map(({ from, state }) => ({ from, state })));
  storage.database.close();
});
