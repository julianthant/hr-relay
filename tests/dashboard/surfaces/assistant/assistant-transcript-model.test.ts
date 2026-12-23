import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { restoredState } from "../../../../src/dashboard/surfaces/assistant/assistant-transcript-model.js";
import { AssistantM1ConversationWireSchema, AssistantReplyPartSchema, type AssistantReplyPart } from "../../../../src/models/dashboard/assistant.js";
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
  const unmarked = reply(), marked = (["open", "answered", "superseded"] as const).map((state, from) => ({ messageId: reply(), from, state,
    ...(state === "answered" ? { answer: { messageId: randomUUID(), at: T } } : {}) }));
  const view = AssistantM1ConversationWireSchema.parse({ ...storage.history.conversation(chat, T), sessions: [], proposals: marked });
  const shown = new Map(restoredState(view)?.messages.map(message => [message.id, message.proposal]));
  assert.equal(shown.get(unmarked), undefined);
  assert.deepEqual(marked.map(({ messageId }) => shown.get(messageId)), view.proposals);
  storage.database.close();
});

it("says who said yes once: on the frame when there is one, otherwise above the result", () => {
  const storage = assistantM1HistoryFixture({ now: T, acceptedAt: T }), chat = storage.create();
  const turn = (text: string, extra: (acceptedMessageId: string) => AssistantReplyPart[]) => {
    const accepted = storage.history.accept({ ...storage.input(chat, text), proposalAnswer: null });
    if (accepted.state !== "accepted") assert.fail();
    const id = randomUUID(), yes = accepted.acceptedTurn.messageId;
    const parts: AssistantReplyPart[] = [...extra(yes), { kind: "text", runs: [{ kind: "plain", text: "Said." }] }];
    assert.ok(storage.history.settle(accepted, { delivery: "answered", usage, reply: { id, kind: "answer", parts, modelText: "x" } }, T));
    return { id, yes };
  };
  const proposal = turn("Start it", () => []);
  const result = turn("yes", acceptedMessageId => [AssistantReplyPartSchema.parse({ kind: "answered", at: T, attribution: { kind: "assistant", requestedBy: "local-operator",
    profileId: storage.profileId(), conversationId: chat, acceptedMessageId, binding: { kind: "session", actionId: randomUUID() } } })]);
  const shown = (proposals: readonly unknown[]) => restoredState(AssistantM1ConversationWireSchema.parse({ ...storage.history.conversation(chat, T), sessions: [], proposals }))
    ?.messages.find(message => message.id === result.id);
  const kinds = (proposals: readonly unknown[]) => shown(proposals)?.parts?.map(part => part.kind);
  const answered = { messageId: proposal.id, from: 0, state: "answered", answer: { messageId: result.yes, at: T } };
  assert.deepEqual(kinds([]), ["answered", "text"]);
  assert.deepEqual(kinds([answered]), ["text"]);
  assert.equal(shown([answered, { messageId: result.id, from: 1, state: "open" }])?.proposal?.from, 0);
  storage.database.close();
});

it("carries the time of each stored message and the run a watch message is about, but no time for an imported message", () => {
  const storage = assistantM1HistoryFixture({ now: T, acceptedAt: T }), chat = storage.create(), runId = randomUUID();
  const accepted = storage.history.accept({ ...storage.input(chat), proposalAnswer: null });
  if (accepted.state !== "accepted") assert.fail();
  const said = { kind: "text" as const, runs: [{ kind: "plain" as const, text: "Said." }] };
  assert.ok(storage.history.settle(accepted, { delivery: "answered", usage, reply: { id: randomUUID(), kind: "answer", parts: [said], modelText: "x" } }, T));
  const stored = storage.history.conversation(chat, T) ?? assert.fail();
  const target = { kind: "run", runId, day: "2026-11-09", section: "logs" };
  const finished = { kind: "text", runs: [{ kind: "plain", text: "Finished: " }, { kind: "link", label: "Sample Dana", target }] };
  const watch = { ...stored.messages[1], id: randomUUID(), ordinal: 3, payload: { parts: [finished], recording: { kind: "run-watch" } } };
  const read = (importTotal: number) => {
    const view = AssistantM1ConversationWireSchema.parse({ ...stored, importTotal, messages: [...stored.messages, watch], sessions: [] });
    const served = new Set(view.messages.map(message => message.id));
    return restoredState(view)?.messages.filter(message => served.has(message.id));
  };
  assert.deepEqual(read(0)?.map(({ at, watchedRun }) => [at, watchedRun]), [[T, undefined], [T, undefined], [T, runId]]);
  assert.deepEqual(read(2)?.map(({ at }) => at), [undefined, undefined, T]);
  storage.database.close();
});
