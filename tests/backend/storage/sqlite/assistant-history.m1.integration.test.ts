import { aggregateAssistantUsage } from "../../../../src/models/dashboard/assistant-usage.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { assistantMessageFromRow, assistantM1MessageFromRow } from "../../../../src/backend/storage/sqlite/assistant-history.js";
import { historyEditToken, assistantM1HistoryFixture } from "../../../support/helpers/assistant-m1-history-fixture.js";
import { ASSISTANT_CHATS_MAX, AssistantM1MessagePayloadSchema } from "../../../../src/models/dashboard/assistant.js";
import { assistantDraftDigest } from "../../../../src/rules/validation/assistant-draft-digest.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";

const NOW = "2026-11-08T12:00:00.000Z", LATER = "2026-11-08T12:05:00.000Z";
const databases: DatabaseSync[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
const parts = (text: string) => [{ kind: "text" as const, runs: [{ kind: "plain" as const, text }] }];
function world() {
  const fixture = assistantM1HistoryFixture({ now: NOW, acceptedAt: LATER }); databases.push(fixture.database); return fixture;
}

it("keeps queued turns and their attachment stages across repository restart, promotes only the head, and refuses to revive a removed send", () => {
  const w = world(), conversationId = w.create(), attachmentId = randomUUID();
  assert.deepEqual(w.history.queueView(conversationId, LATER), { revision: 0, activeId: null, items: [] });
  w.history.stage({ id: attachmentId, conversationId, mediaType: "text/plain", name: "Notes.txt", bytes: new TextEncoder().encode("synthetic notes"), now: LATER });
  const accepted = w.history.accept(w.input(conversationId));
  assert.equal(accepted.state, "accepted");
  const first = { operation: "enqueue" as const, expectedQueueRevision: 0, request: { conversationId, expectedRevision: w.revision(conversationId), messageId: randomUUID(), message: "First", attachments: [attachmentId] } };
  const second = { operation: "enqueue" as const, expectedQueueRevision: 1, request: { ...first.request, messageId: randomUUID(), message: "Second", attachments: undefined } };
  const preference = { slug: "gpt-6.1-sol", effort: "medium" } as const;
  w.history.changeQueue(first, LATER, preference);
  w.history.changeQueue(second, LATER, preference);
  w.history.changeQueue({ operation: "edit", conversationId, messageId: first.request.messageId, expectedQueueRevision: 2, message: "Edited first" }, LATER);
  w.history.changeQueue({ operation: "remove", conversationId, messageId: second.request.messageId, expectedQueueRevision: 3 }, LATER);
  assert.throws(() => w.history.changeQueue(second, LATER, preference), /ASSISTANT_CONVERSATION_STALE/u);

  const restarted = w.restart(), recovered = "2026-11-08T12:30:00.000Z";
  assert.equal(restarted.settleInterrupted(recovered), 1);
  assert.deepEqual(restarted.queueView(conversationId, recovered), { revision: 4, activeId: null,
    items: [{ messageId: first.request.messageId, message: "Edited first", attachments: [{ id: attachmentId, name: "Notes.txt" }] }] });
  const head = restarted.queueHead(conversationId, recovered); assert.ok(head);
  assert.equal(head.mayAnswer, false);
  const reread = restarted.conversation(conversationId, recovered); assert.ok(reread);
  const nowSending = { ...w.input(conversationId), expectedRevision: reread.revision, messageId: head.request.messageId, text: head.request.message,
    attachments: [attachmentId], now: recovered, queued: true as const };
  assert.throws(() => w.outer(() => { restarted.accept(nowSending); throw new Error("rollback"); }), /rollback/u);
  assert.equal(restarted.queueHead(conversationId, recovered)?.request.messageId, first.request.messageId);
  assert.equal(restarted.accept(nowSending).state, "accepted");
  assert.equal(restarted.queueHead(conversationId, recovered), undefined);
  assert.deepEqual(restarted.turnAttachments(first.request.messageId, recovered).map(file => file.id), [attachmentId]);
  assert.equal(restarted.repeat(nowSending)?.state, "repeat");
});

it("keeps the left-out mark from the queue to the stored message and hides the files sent before it", () => {
  const w = world(), conversationId = w.create();
  const file = (name: string) => {
    const id = randomUUID();
    w.history.stage({ id, conversationId, mediaType: "application/pdf", name, bytes: new TextEncoder().encode(name), now: LATER });
    return id;
  };
  const answer = (attempt: ReturnType<typeof w.history.accept>) => {
    assert.ok(attempt.state === "accepted");
    w.history.settle(attempt, { delivery: "answered", usage: { state: "measured", callCount: 1, inputTokens: 4, outputTokens: 2, totalTokens: 6 } }, LATER);
  };
  const older = { ...w.input(conversationId), attachments: [file("older.pdf")] };
  answer(w.history.accept(older));
  assert.equal(w.history.attachment(conversationId, older.attachments[0], LATER)?.name, "older.pdf");

  const kept = file("kept.pdf"), messageId = randomUUID();
  const request = { conversationId, expectedRevision: w.revision(conversationId), messageId, message: "File these", attachments: [kept], attachmentsLeftOut: true as const };
  const enqueue = { operation: "enqueue" as const, expectedQueueRevision: 0, request };
  assert.equal(w.history.changeQueue(enqueue, LATER, { slug: "gpt-6.1-sol", effort: "medium" }), true);
  assert.equal(w.history.changeQueue(enqueue, LATER, { slug: "gpt-6.1-sol", effort: "medium" }), false);
  const { attachmentsLeftOut: _mark, ...unmarked } = request;
  assert.throws(() => w.history.changeQueue({ ...enqueue, request: unmarked }, LATER), /ASSISTANT_CONVERSATION_STALE/u);
  w.history.changeQueue({ operation: "edit", conversationId, messageId, expectedQueueRevision: 1, message: "File them" }, LATER);

  const restarted = w.restart();
  assert.equal(restarted.queueHead(conversationId, LATER)?.request.attachmentsLeftOut, true);
  const plain = { ...w.input(conversationId, "File them"), messageId, attachments: [kept], queued: true as const };
  assert.throws(() => restarted.accept(plain), /ASSISTANT_CONVERSATION_STALE/u);
  const marked = { ...plain, attachmentsLeftOut: true as const };
  const attempt = restarted.accept(marked);
  assert.ok(attempt.state === "accepted");
  assert.equal(attempt.acceptedTurn.attachmentsLeftOut, true);
  assert.equal(restarted.repeat(marked)?.state, "repeat");
  assert.throws(() => restarted.repeat(plain), /ASSISTANT_CONVERSATION_STALE/u);

  const reopened = w.restart();
  assert.equal(reopened.attachment(conversationId, older.attachments[0], LATER), undefined);
  assert.deepEqual(reopened.turnAttachments(older.messageId, LATER), []);
  assert.equal(reopened.attachment(conversationId, kept, LATER)?.name, "kept.pdf");
  assert.deepEqual(reopened.turnAttachments(messageId, LATER).map(({ name }) => name), ["kept.pdf"]);
  assert.equal(reopened.settleInterrupted(LATER), 1);
  const later = { ...w.input(conversationId), attachments: [file("later.pdf")] };
  assert.equal(reopened.accept(later).state, "accepted");
  assert.equal(reopened.attachment(conversationId, later.attachments[0], LATER)?.name, "later.pdf");
});

it("replays only answered turns in order, returns files in send order, repeats stored facts and never resumes an interrupted send", () => {
  const w = world(), conversationId = w.create();
  const usage = aggregateAssistantUsage([undefined]);
  const [second, first] = ["second.pdf", "first.pdf"].map(name => {
    const id = randomUUID();
    w.history.stage({ id, conversationId, mediaType: "application/pdf", name, bytes: new TextEncoder().encode(name), now: LATER });
    return id;
  });
  assert.ok(first !== undefined && second !== undefined);
  const attachments = [first, second];
  const send = (text: string, files: readonly string[] = []) => {
    const input = { ...w.input(conversationId, text), attachments: files };
    const attempt = w.history.accept(input);
    assert.ok(attempt.state === "accepted");
    return { input, attempt };
  };
  const answered = send("Answered", attachments);
  w.history.settle(answered.attempt, { delivery: "answered", usage }, LATER);
  w.history.settle(send("Refused").attempt, { delivery: "refused", code: "ASSISTANT_UNAVAILABLE", usage }, LATER);
  w.history.settle(send("Unknown").attempt, { delivery: "delivery-unknown", usage }, LATER);
  const last = send("Answered later");
  w.history.settle(last.attempt, { delivery: "answered", usage }, LATER);
  const interrupted = send("Interrupted");
  const replayed = () => w.history.replay(conversationId, w.history.nextOrdinal(conversationId, LATER), LATER).map(row => row.messageId);
  assert.deepEqual(replayed(), [answered.input.messageId, last.input.messageId]);
  assert.deepEqual(w.history.turnAttachments(answered.input.messageId, LATER).map(({ id, bytes }) => [id, new TextDecoder().decode(bytes)]),
    [[first, "first.pdf"], [second, "second.pdf"]]);

  const repeat = w.history.accept(interrupted.input);
  assert.equal(repeat.state, "repeat");
  assert.deepEqual(repeat.acceptedTurn, interrupted.attempt.acceptedTurn);
  const restarted = w.restart();
  assert.equal(restarted.settleInterrupted(LATER), 1);
  assert.equal(restarted.sending(interrupted.attempt, LATER), false);
  assert.equal(restarted.conversation(conversationId, LATER)?.messages.at(-1)?.delivery, "delivery-unknown");
  assert.deepEqual(replayed(), [answered.input.messageId, last.input.messageId]);
});

it("prepares real accepted metadata, pending usage and one atomic structured reply settlement", () => {
  const w = world(), id = w.create(), input = w.input(id), accepted = w.history.accept(input);
  assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") assert.fail();
  assert.equal(accepted.conversationCreatedAt, NOW);
  assert.deepEqual(accepted.acceptedTurn, { conversationId: id, messageId: input.messageId, ordinal: 1, acceptedRevision: 2,
    acceptedAt: LATER, profileId: w.profileId(), epoch: 7, proposalAnswer: null });
  assert.throws(() => assistantMessageFromRow(w.database.prepare("SELECT * FROM assistant_messages").get()), "the active reader has no next-format fallback");
  const before = w.history.conversation(id, LATER); assert.ok(before);
  assert.deepEqual(before.messages[0]?.payload.recording, { kind: "accepted-turn", acceptedTurn: accepted.acceptedTurn, usage: { state: "pending" } });
  const generation = w.generation();
  assert.equal(w.history.accept({ ...input, expectedRevision: 1 }).state, "repeat"); assert.equal(w.generation(), generation);
  assert.throws(() => w.history.accept({ ...input, modelText: "changed" }));
  assert.equal(w.history.sending(accepted, LATER), true);
  const usage = aggregateAssistantUsage([{ state: "measured", inputTokens: 5, outputTokens: 3, totalTokens: 8 }]);
  const replyId = randomUUID();
  assert.equal(w.history.settle(accepted, { delivery: "answered", usage,
    reply: { id: replyId, kind: "answer", parts: parts("Server answer"), modelText: "Answer [[R1.g1]]" } }, LATER), 3);
  const view = w.history.conversation(id, LATER); assert.ok(view);
  assert.deepEqual(view.messages.map(row => row.payload.recording), [
    { kind: "accepted-turn", acceptedTurn: accepted.acceptedTurn, usage }, { kind: "reply", acceptedMessageId: input.messageId }]);
  assert.deepEqual(view.messages[1]?.payload.parts, parts("Server answer"));
  assert.equal(JSON.stringify(view).includes("modelText"), false); assert.equal(JSON.stringify(view).includes("subjectRef"), false);
  assert.deepEqual(w.history.replay(id, 3, LATER), [{ role: "operator", modelText: input.modelText, messageId: input.messageId }, { role: "assistant", modelText: "Answer [[R1.g1]]" }]);
  const settledGeneration = w.generation();
  assert.equal(w.history.settle(accepted, { delivery: "delivery-unknown", usage }, LATER), undefined);
  assert.equal(w.generation(), settledGeneration);
});
it("rolls back malformed settlement, correlation and changed accepted data under the prepared SQL fence", () => {
  const w = world(), id = w.create(), input = w.input(id), attempt = w.history.accept(input);
  const generation = w.generation(), before = w.database.prepare("SELECT * FROM assistant_messages").get(); assert.ok(before);
  assert.throws(() => w.history.settle(attempt, { delivery: "answered", usage: aggregateAssistantUsage([]),
    reply: { id: randomUUID(), kind: "answer", parts: [], modelText: "invalid" } }, LATER));
  assert.deepEqual(w.database.prepare("SELECT * FROM assistant_messages").get(), before); assert.equal(w.generation(), generation);
  assert.equal(w.history.sending(attempt, LATER), true, "rolled-back settlement retains the real attempt");
  const row = assistantM1MessageFromRow(before);
  assert.equal(row.payload.recording.kind, "accepted-turn");
  if (row.payload.recording.kind !== "accepted-turn") assert.fail();
  const finalPayload = { ...row.payload, recording: { ...row.payload.recording, usage: aggregateAssistantUsage([]) } };
  for (const patch of ["model_text='changed'", "ordinal=2", "created_at='2026-11-08T12:01:00.000Z'"]) {
    assert.throws(() => w.database.prepare(`UPDATE assistant_messages SET delivery='answered',payload_json=?,${patch} WHERE id=?`)
      .run(canonicalJsonStringify(finalPayload), input.messageId), /assistant-message-immutable/u);
  }
  for (const payload of [{ ...finalPayload, parts: parts("changed") }, { ...finalPayload, recording: { ...finalPayload.recording,
    acceptedTurn: { ...finalPayload.recording.acceptedTurn, epoch: 8 } } }, {}]) {
    assert.throws(() => w.database.prepare("UPDATE assistant_messages SET delivery='answered',payload_json=? WHERE id=?")
      .run(canonicalJsonStringify(payload), input.messageId), /assistant-message-immutable/u);
  }
  for (const acceptedTurn of [{ ...row.payload.recording.acceptedTurn, messageId: randomUUID() }, { ...row.payload.recording.acceptedTurn, acceptedAt: NOW },
    { ...row.payload.recording.acceptedTurn, ordinal: 2 }]) {
    assert.throws(() => assistantM1MessageFromRow({ ...before, payload_json: canonicalJsonStringify({ ...row.payload,
      recording: { ...row.payload.recording, acceptedTurn } }) }));
  }
  const other = w.create();
  w.database.prepare("INSERT INTO assistant_messages VALUES(?,?,1,'assistant','answer','model',NULL,NULL,'settled',NULL,?,?,?)")
    .run(randomUUID(), other, canonicalJsonStringify({ parts: parts("Foreign reply"), recording: { kind: "reply", acceptedMessageId: input.messageId } }), LATER, LATER);
  assert.throws(() => w.history.conversation(other, LATER));
});
it("holds clear, live epoch changes and interrupted sends without inventing accounting", () => {
  const w = world(), id = w.create(), input = w.input(id), attempt = w.history.accept(input);
  w.changeEpoch();
  assert.equal(w.history.sending(attempt, LATER), false);
  assert.equal(w.history.settle(attempt, { delivery: "answered", usage: aggregateAssistantUsage([]) }, LATER), undefined);
  assert.throws(() => w.history.accept(input));
  assert.equal(w.history.settleInterrupted(LATER), 1);
  const view = w.history.conversation(id, LATER); assert.ok(view);
  assert.equal(view.messages[0]?.delivery, "delivery-unknown");
  assert.equal(view.messages[0]?.payload.recording.kind, "accepted-turn");
  assert.deepEqual(AssistantM1MessagePayloadSchema.parse(view.messages[0]?.payload).recording,
    { kind: "accepted-turn", acceptedTurn: { conversationId: id, messageId: input.messageId, ordinal: 1, acceptedRevision: 2,
      acceptedAt: LATER, profileId: w.profileId(), epoch: 7, proposalAnswer: null }, usage: { state: "pending" } });
  assert.equal(w.history.settleInterrupted(LATER), 0);
  const next = w.input(id), nextAttempt = w.history.accept(next);
  w.history.apply({ operation: "clear", conversationId: id, expectedRevision: w.revision(id), expectedEditToken: historyEditToken(w.history, id, LATER) }, LATER);
  assert.equal(w.history.settle(nextAttempt, { delivery: "delivery-unknown", usage: aggregateAssistantUsage([undefined]) }, LATER), undefined);
  assert.equal(w.history.conversation(id, LATER), undefined);
  const foreign = world().create();
  assert.equal(w.history.conversation(foreign, LATER), undefined);
  assert.throws(() => w.history.apply({ operation: "draft", conversationId: foreign, draft: "x", composer: "" }, LATER));
});
it("imports literal/empty inert rows once and keeps CAS, drafts, selection, limits and semantic profile budget", () => {
  const w = world(), id = randomUUID(), rows = [{ messageId: randomUUID(), role: "operator" as const, text: "" },
    { messageId: randomUUID(), role: "assistant" as const, text: "**literal** [[R1.g1]]" }];
  const batch = { operation: "import" as const, conversationId: id, title: "Imported", draft: "d", composer: "c", notice: null,
    total: 2, start: 1, messages: rows };
  w.history.apply(batch, NOW); const generation = w.generation(); w.history.apply(batch, NOW); assert.equal(w.generation(), generation);
  const view = w.history.conversation(id, NOW); assert.ok(view);
  assert.deepEqual(view.messages.map(row => row.payload.parts), [[], parts(rows[1].text)]);
  assert.ok(view.messages.every(row => row.payload.recording.kind === "unrecorded")); assert.deepEqual(w.history.replay(id, 9, NOW), []);
  w.history.apply({ operation: "draft", conversationId: id, previousDigest: assistantDraftDigest(id, batch), draft: "new", composer: "composer" }, NOW);
  assert.equal(w.revision(id), 2);
  w.history.apply({ operation: "rename", conversationId: id, expectedRevision: 2, expectedEditToken: historyEditToken(w.history, id, NOW), title: "Renamed" }, NOW);
  assert.throws(() => w.history.apply({ operation: "select", conversationId: id, expectedRevision: 2 }, NOW));
  w.history.apply({ operation: "select", conversationId: id, expectedRevision: 3 }, NOW); assert.equal(w.history.list(NOW).selectedId, id);
  const a = randomUUID(), b = randomUUID(), base = { operation: "import" as const, draft: "", composer: "", notice: null };
  w.history.apply({ operation: "clear", conversationId: id, expectedRevision: 4, expectedEditToken: historyEditToken(w.history, id, NOW) }, NOW);
  const full = (count: number) => Array.from({ length: count }, () => ({ messageId: randomUUID(), role: "assistant" as const, text: "x".repeat(8000) }));
  w.history.apply({ ...base, conversationId: a, title: "A", total: 200, start: 1, messages: full(200) }, NOW);
  w.history.apply({ ...base, conversationId: b, title: "B", total: 49, start: 1, messages: full(49) }, NOW);
  w.history.apply({ operation: "draft", conversationId: b, draft: "x".repeat(4000), composer: "x".repeat(3998) }, NOW);
  const before = w.generation();
  assert.throws(() => w.history.apply({ operation: "local", conversationId: b, expectedRevision: w.revision(b), messageId: randomUUID(), text: "x" }, NOW));
  assert.equal(w.generation(), before); assert.equal(w.history.conversation(b, NOW)?.messages.length, 49);
  assert.throws(() => w.history.accept(w.input(a)), /ASSISTANT_CHAT_FULL/u);
});
it("claims attachment bytes once, enforces owned reads and preserves accepted bytes at startup", () => {
  const w = world(), id = w.create(), other = w.create(), input = w.input(id), bytes = new TextEncoder().encode("fixture");
  const stage = w.history.stage({ id: randomUUID(), conversationId: id, mediaType: "text/plain", name: "fixture.txt", bytes, now: LATER });
  assert.equal(w.history.attachment(id, stage.id, LATER), undefined);
  w.history.accept({ ...input, attachments: [stage.id] });
  assert.deepEqual(w.history.turnAttachments(input.messageId, LATER).map(file => [...file.bytes]), [[...bytes]]);
  assert.equal(w.history.attachment(other, stage.id, LATER), undefined);
  assert.equal(w.history.settleInterrupted(LATER), 1);
  assert.deepEqual(w.history.turnAttachments(input.messageId, LATER).map(file => [...file.bytes]), [[...bytes]]);
  assert.throws(() => w.history.turnAttachments(randomUUID(), LATER));
});
it("stores refused/uncertain accounting once and keeps an old card row inert", () => {
  const w = world(), id = w.create(), first = w.input(id), firstAttempt = w.history.accept(first);
  const usage = aggregateAssistantUsage([undefined]);
  assert.equal(w.history.settle(firstAttempt, { delivery: "refused", code: "ASSISTANT_UNAVAILABLE", usage }, LATER), 3);
  const next = w.input(id), nextAttempt = w.history.accept(next);
  w.history.settle(nextAttempt, { delivery: "delivery-unknown", usage }, LATER);
  const rows = w.history.conversation(id, LATER)?.messages; assert.ok(rows);
  assert.deepEqual(rows.map(row => row.delivery), ["refused", "delivery-unknown"]);
  assert.equal("appendDecision" in w.history, false, "no Confirm decision is ever recorded");
  const nextId = w.create(), accepted = w.input(nextId), acceptedAttempt = w.history.accept(accepted);
  w.history.settle(acceptedAttempt, { delivery: "answered", usage: aggregateAssistantUsage([]),
    reply: { id: randomUUID(), kind: "proposal", actionId: randomUUID(), parts: [{ kind: "text", runs: [
      { kind: "bold", text: "Preview" }, { kind: "value", value: "new", previous: "old" }] }], modelText: "Preview" } }, LATER);
  assert.equal(w.history.conversation(nextId, LATER)?.messages[1]?.kind, "proposal");
});
it("rolls back the actual pending-usage update and reply insert when semantic profile budget is exceeded", () => {
  const w = world(), a = randomUUID(), b = randomUUID(), base = { operation: "import" as const, draft: "", composer: "", notice: null };
  const rows = (count: number) => Array.from({ length: count }, () => ({ messageId: randomUUID(), role: "assistant" as const, text: "x".repeat(8000) }));
  w.history.apply({ ...base, conversationId: a, title: "A", total: 200, start: 1, messages: rows(200) }, NOW);
  w.history.apply({ ...base, conversationId: b, title: "B", total: 49, start: 1, messages: rows(49) }, NOW);
  w.history.apply({ operation: "draft", conversationId: b, draft: "x".repeat(4000), composer: "x".repeat(3997) }, NOW);
  const input = w.input(b, "x"), attempt = w.history.accept(input);
  const before = w.history.conversation(b, LATER), generation = w.generation();
  assert.throws(() => w.history.settle(attempt, { delivery: "answered", usage: aggregateAssistantUsage([]),
    reply: { id: randomUUID(), kind: "answer", parts: parts("x"), modelText: "x" } }, LATER), /ASSISTANT_HISTORY_FULL/u);
  assert.equal(w.generation(), generation); assert.deepEqual(w.history.conversation(b, LATER), before);
});
it("reserves the pending reply slot, expires chats, and refuses foreign attachment claims atomically", () => {
  const w = world(), id = w.create(), other = w.create();
  const foreign = w.history.stage({ id: randomUUID(), conversationId: other, mediaType: "text/plain", name: "foreign.txt", bytes: new TextEncoder().encode("foreign"), now: NOW });
  const own = w.history.stage({ id: randomUUID(), conversationId: id, mediaType: "text/plain", name: "own.txt", bytes: new TextEncoder().encode("own"), now: NOW });
  const input = w.input(id), before = w.generation();
  assert.throws(() => w.history.accept({ ...input, attachments: [own.id, foreign.id] }));
  assert.equal(w.history.attachment(id, own.id, LATER), undefined, "the earlier claim rolled back too");
  assert.equal(w.generation(), before); assert.equal(w.history.conversation(id, NOW)?.messages.length, 0); assert.equal(w.revision(id), 1);
  const expiry = w.history.list(NOW).chats[0]?.expiresAt; assert.ok(expiry);
  assert.equal(w.history.conversation(id, expiry), undefined); assert.equal(w.history.list(expiry).chats.length, 0);
  assert.equal(w.history.reclaimExpired(expiry), 2);
  const full = randomUUID();
  w.history.apply({ operation: "import", conversationId: full, title: "Full", draft: "", composer: "", notice: null,
    total: 198, start: 1, messages: Array.from({ length: 198 }, () => ({ messageId: randomUUID(), role: "assistant", text: "x" })) }, NOW);
  const send = w.input(full, "x"), attempt = w.history.accept(send);
  assert.throws(() => w.history.apply({ operation: "local", conversationId: full, expectedRevision: w.revision(full), messageId: randomUUID(), text: "Cannot take reply slot" }, LATER), /ASSISTANT_CHAT_FULL/u);
  w.history.settle(attempt, { delivery: "answered", usage: aggregateAssistantUsage([]),
    reply: { id: randomUUID(), kind: "answer", parts: parts("Last"), modelText: "Last" } }, LATER);
  assert.equal(w.history.conversation(full, LATER)?.messages.length, 200);
});

it("refuses an old actual attempt after Clear and same-ID recreation", () => {
  const w = world(), id = w.create(), input = w.input(id), old = w.history.accept(input);
  w.history.apply({ operation: "clear", conversationId: id, expectedRevision: w.revision(id), expectedEditToken: historyEditToken(w.history, id, LATER) }, LATER);
  w.history.apply({ operation: "create", conversationId: id, title: "Recreated" }, LATER);
  const current = w.history.accept({ ...input, expectedRevision: 1 });
  const before = w.history.conversation(id, LATER), generation = w.generation();
  assert.equal(w.history.sending(old, LATER), false);
  assert.equal(w.history.settle(old, { delivery: "answered", usage: aggregateAssistantUsage([]) }, LATER), undefined);
  assert.equal(w.generation(), generation); assert.deepEqual(w.history.conversation(id, LATER), before);
  assert.equal(w.history.sending(current, LATER), true);
  assert.equal(w.history.settle(current, { delivery: "answered", usage: aggregateAssistantUsage([]) }, LATER), 3);
});

it("preserves positional import/CAS and the exact chat bound in the prepared owner", () => {
  const w = world(), id = randomUUID(), messages = Array.from({ length: 4 }, (_, index) => ({ messageId: randomUUID(), role: "assistant" as const, text: `Row ${String(index)}` }));
  const batch = { operation: "import" as const, conversationId: id, title: "Imported", draft: "", composer: "", notice: null, total: 4 };
  w.history.apply({ ...batch, start: 1, messages: messages.slice(0, 2) }, NOW);
  const generation = w.generation();
  assert.throws(() => w.history.apply({ ...batch, start: 4, messages: messages.slice(3) }, NOW));
  assert.throws(() => w.history.apply({ ...batch, title: "Changed", start: 3, messages: messages.slice(2) }, NOW));
  assert.throws(() => w.history.apply({ ...batch, start: 1, messages: [{ ...messages[0], text: "Changed" }, messages[1]] }, NOW));
  assert.equal(w.generation(), generation);
  w.history.apply({ ...batch, start: 3, messages: messages.slice(2) }, NOW);
  assert.deepEqual(w.history.conversation(id, NOW)?.messages.map(row => row.id), messages.map(row => row.messageId));
  for (let index = 1; index < ASSISTANT_CHATS_MAX; index++) w.create(`Chat ${String(index)}`);
  assert.equal(w.history.list(NOW).chats.length, ASSISTANT_CHATS_MAX);
  assert.throws(() => w.create("Too many"), /ASSISTANT_CHAT_LIMIT/u);
});
it("separates same-ID same-clock attempts privately and never gives repeats a fresh live identity", () => {
  const w = world(), id = w.create(), input = { ...w.input(id), now: NOW }, old = w.history.accept(input);
  const repeated = w.history.accept(input);
  assert.equal(repeated.state, "repeat");
  assert.equal(w.history.sending(repeated, NOW), false);
  const repeatGeneration = w.generation();
  assert.equal(w.history.settle(repeated, { delivery: "answered", usage: aggregateAssistantUsage([]) }, NOW), undefined);
  assert.equal(w.generation(), repeatGeneration);
  assert.equal(w.history.sending(old, NOW), true, "repeat readback does not replace the original live attempt");
  w.history.apply({ operation: "clear", conversationId: id, expectedRevision: w.revision(id), expectedEditToken: historyEditToken(w.history, id, NOW) }, NOW);
  w.history.apply({ operation: "create", conversationId: id, title: "Chat" }, NOW);
  const current = w.history.accept(input);
  assert.deepEqual(current.acceptedTurn, old.acceptedTurn, "every persisted accepted field is identical");
  assert.equal(current.conversationCreatedAt, old.conversationCreatedAt);
  const before = w.history.conversation(id, NOW), generation = w.generation();
  assert.equal(w.history.sending(old, NOW), false);
  assert.equal(w.history.settle(old, { delivery: "answered", usage: aggregateAssistantUsage([]) }, NOW), undefined);
  assert.equal(w.generation(), generation); assert.deepEqual(w.history.conversation(id, NOW), before);
  assert.equal(w.history.sending(current, NOW), true);
  assert.equal(w.history.settle(current, { delivery: "answered", usage: aggregateAssistantUsage([]) }, NOW), 3);
  assert.equal(w.history.sending(current, NOW), false);
});

it("restores stored facts after owner restart without restoring a live attempt", () => {
  const w = world(), id = w.create(), input = w.input(id), actual = w.history.accept(input), restarted = w.restart();
  assert.equal(restarted.sending(actual, LATER), false);
  const repeat = restarted.accept(input); assert.equal(repeat.state, "repeat");
  assert.equal(restarted.sending(repeat, LATER), false);
  const generation = w.generation();
  assert.equal(restarted.settle(repeat, { delivery: "answered", usage: aggregateAssistantUsage([]) }, LATER), undefined);
  assert.equal(w.generation(), generation);
  assert.equal(restarted.settleInterrupted(LATER), 1);
  const row = restarted.conversation(id, LATER)?.messages[0]; assert.ok(row);
  assert.equal(row.delivery, "delivery-unknown"); assert.equal(row.payload.recording.kind, "accepted-turn");
  if (row.payload.recording.kind !== "accepted-turn") assert.fail();
  assert.deepEqual(row.payload.recording.usage, { state: "pending" });
});

for (const operation of ["clear", "settle", "interrupt", "expire"] as const) it(`preserves the actual sending right after nested ${operation} and outer rollback`, () => {
  const w = world(), id = w.create(), attempt = w.history.accept(w.input(id));
  const before = w.history.conversation(id, LATER), generation = w.generation();
  assert.throws(() => w.outer(() => {
    if (operation === "clear") w.history.apply({ operation: "clear", conversationId: id, expectedRevision: w.revision(id), expectedEditToken: historyEditToken(w.history, id, LATER) }, LATER);
    if (operation === "settle") w.history.settle(attempt, { delivery: "answered", usage: aggregateAssistantUsage([]) }, LATER);
    if (operation === "interrupt") w.history.settleInterrupted(LATER);
    if (operation === "expire") {
      const expiry = w.history.list(NOW).chats[0]?.expiresAt; assert.ok(expiry); w.history.reclaimExpired(expiry);
    }
    throw new Error("outer-rollback");
  }), /outer-rollback/u);
  assert.equal(w.generation(), generation); assert.deepEqual(w.history.conversation(id, LATER), before);
  assert.equal(w.history.sending(attempt, LATER), true);
  assert.equal(w.history.settle(attempt, { delivery: "answered", usage: aggregateAssistantUsage([]) }, LATER), 3);
});
it("publishes a new nested acceptance only after outer commit and grants no right on rollback", () => {
  const w = world(), id = w.create(), input = w.input(id);
  let rolledBack: ReturnType<typeof w.history.accept> | undefined;
  assert.throws(() => w.outer(() => {
    rolledBack = w.history.accept(input);
    assert.equal(w.history.sending(rolledBack, LATER), false, "SAVEPOINT release is not publication");
    throw new Error("outer-rollback");
  }), /outer-rollback/u);
  assert.ok(rolledBack); assert.equal(w.history.sending(rolledBack, LATER), false);
  assert.equal(w.history.conversation(id, LATER)?.messages.length, 0);
  const committed = w.outer(() => {
    const accepted = w.history.accept(input); assert.equal(w.history.sending(accepted, LATER), false); return accepted;
  });
  assert.equal(w.history.sending(rolledBack, LATER), false);
  assert.equal(w.history.sending(committed, LATER), true);
  assert.equal(w.outer(() => w.history.settle(committed, { delivery: "answered", usage: aggregateAssistantUsage([]) }, LATER)), 3);
  assert.equal(w.history.sending(committed, LATER), false);
});
it("discards inner-savepoint publications while committing unrelated outer work", () => {
  const w = world(), id = w.create(), attempt = w.history.accept(w.input(id)), generation = w.generation();
  w.outer(() => {
    assert.throws(() => w.outer(() => {
      w.history.settle(attempt, { delivery: "answered", usage: aggregateAssistantUsage([]) }, LATER);
      throw new Error("inner-rollback");
    }), /inner-rollback/u);
    w.history.apply({ operation: "draft", conversationId: id, draft: "retained", composer: "" }, LATER);
  });
  assert.equal(w.generation(), generation + 1);
  assert.equal(w.history.conversation(id, LATER)?.draft, "retained");
  assert.equal(w.history.sending(attempt, LATER), true);
  assert.equal(w.history.settle(attempt, { delivery: "answered", usage: aggregateAssistantUsage([]) }, LATER), 3);
});

it("reads authentic repeats before remasking without exposing replay or granting a live identity", () => {
  const w = world(), id = w.create(), input = w.input(id), attempt = w.history.accept(input);
  const query = { conversationId: id, messageId: input.messageId, text: input.text, subjectRef: input.subjectRef, attachments: input.attachments, now: LATER };
  const repeat = w.restart().repeat(query); assert.ok(repeat);
  assert.equal(repeat.state, "repeat"); assert.equal(repeat.delivery, "sending");
  assert.deepEqual(repeat.acceptedTurn, attempt.acceptedTurn); assert.deepEqual(repeat.usage, { state: "pending" });
  assert.equal("modelText" in repeat, false); assert.equal("subjectRef" in repeat, false);
  assert.equal(w.history.sending(repeat, LATER), false); assert.equal(w.history.sending(attempt, LATER), true);
  assert.equal(w.history.repeat({ ...query, messageId: randomUUID() }), undefined);
  for (const patch of [{ text: "changed" }, { subjectRef: "run_other_1" }, { attachments: [randomUUID()] }, { conversationId: w.create() }])
    assert.throws(() => w.history.repeat({ ...query, ...patch }), /ASSISTANT_CONVERSATION_STALE/u);
  w.history.settle(attempt, { delivery: "refused", code: "ASSISTANT_UNAVAILABLE", usage: aggregateAssistantUsage([]) }, LATER);
  assert.equal(w.restart().repeat(query)?.delivery, "refused");
  w.changeEpoch(); assert.throws(() => w.history.repeat(query), /ASSISTANT_CONVERSATION_STALE/u);
});
