import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { ASSISTANT_HISTORY_METADATA_MAX_UNITS } from "../../../../src/models/dashboard/assistant.js";
import { assistantDraftDigest } from "../../../../src/rules/validation/assistant-draft-digest.js";
import { historyEditToken, assistantM1HistoryFixture } from "../../../support/helpers/assistant-m1-history-fixture.js";

const NOW = "2026-11-08T12:00:00.000Z", LATER = "2026-11-08T12:05:00.000Z";
const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const database of databases.splice(0)) database.close();
});

function world() {
  const fixture = assistantM1HistoryFixture({ now: NOW, acceptedAt: LATER });
  databases.push(fixture.database);
  return fixture;
}
type World = ReturnType<typeof world>;

const usage = { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;
const said = (text: string) => [{ kind: "text" as const, runs: [{ kind: "plain" as const, text }] }];

function stage(w: World, conversationId: string, name: string): string {
  const id = randomUUID();
  w.history.stage({ id, conversationId, mediaType: "text/plain", name, bytes: new TextEncoder().encode(name), now: LATER });
  return id;
}

function ask(w: World, conversationId: string, attachments: readonly string[] = []) {
  const attempt = w.history.accept({ ...w.input(conversationId), attachments });
  assert.ok(attempt.state === "accepted");
  const replyId = randomUUID(), messageId = attempt.acceptedTurn.messageId;
  w.history.settle(attempt, { delivery: "answered", usage, reply: { id: replyId, kind: "answer", parts: said("Done"), modelText: "Done" } }, LATER);
  return { messageId, replyId };
}

function statements(w: World, read: () => unknown): number {
  const prepare = vi.spyOn(w.database, "prepare");
  read();
  const count = prepare.mock.calls.length;
  prepare.mockRestore();
  return count;
}

it("lists the newest chat first and opens it when several are created in one millisecond", () => {
  const w = world();
  const ids = ["1", "2", "3"].map(digit => `00000000-0000-4000-8000-00000000000${digit}`);
  for (const conversationId of ids) w.history.apply({ operation: "create", conversationId, title: "Chat" }, NOW);
  const listed = w.history.list(NOW);
  assert.deepEqual(listed.chats.map(({ id }) => id), [...ids].reverse());
  assert.equal(listed.selectedId, ids[2]);
});

it("reopens the last chat selected in the same millisecond without changing list order", () => {
  const w = world(), first = w.create(), second = w.create();
  const before = w.history.list(NOW);
  assert.equal(before.selectedId, second);

  assert.deepEqual(w.history.apply({ operation: "select", conversationId: first, expectedRevision: 1 }, NOW),
    { state: "saved", conversationId: first, revision: 2 });
  const reopened = w.restart();
  const selected = reopened.list(NOW);
  assert.deepEqual(selected, {
    chats: before.chats.map(chat => chat.id === first ? { ...chat, revision: 2, editToken: historyEditToken(reopened, first, NOW) } : chat),
    selectedId: first,
  });

  const oldToken = before.chats.find(chat => chat.id === first)?.editToken;
  assert.ok(oldToken);
  const freshToken = historyEditToken(reopened, first, NOW);
  assert.notEqual(freshToken, oldToken);

  const generation = w.generation();
  const clear = { operation: "clear" as const, conversationId: first };
  assert.throws(() => reopened.apply({ ...clear, expectedRevision: 2, expectedEditToken: oldToken }, NOW), /ASSISTANT_CONVERSATION_STALE/u);
  assert.throws(() => reopened.apply({ ...clear, expectedRevision: 1, expectedEditToken: freshToken }, NOW), /ASSISTANT_CONVERSATION_STALE/u);
  assert.throws(() => reopened.apply({ operation: "select", conversationId: second, expectedRevision: 2 }, NOW), /ASSISTANT_CONVERSATION_STALE/u);
  assert.deepEqual(reopened.apply({ operation: "create", conversationId: second, title: "Chat" }, NOW),
    { state: "saved", conversationId: second, revision: 1 });
  assert.equal(w.generation(), generation);
  assert.deepEqual(reopened.list(NOW), selected);

  reopened.apply({ ...clear, expectedRevision: 2, expectedEditToken: freshToken }, NOW);
  assert.equal(w.restart().list(NOW).selectedId, second);
});

it("rejects consent after identical recreation while another window can still edit an untouched chat", () => {
  const w = world(), other = w.create(), conversationId = w.create();
  const before = w.history.conversation(conversationId, NOW);
  const token = () => historyEditToken(w.history, conversationId, NOW);
  const expectedEditToken = token(), otherToken = historyEditToken(w.history, other, NOW);
  const clear = { operation: "clear" as const, conversationId, expectedRevision: 1, expectedEditToken };
  w.history.apply(clear, NOW);
  w.history.apply({ operation: "create", conversationId, title: "Chat" }, NOW);
  assert.deepEqual(w.history.conversation(conversationId, NOW), before);
  assert.throws(() => w.history.apply(clear, NOW), /ASSISTANT_CONVERSATION_STALE/u);
  const fresh = token();
  assert.notEqual(fresh, expectedEditToken);
  assert.throws(() => w.history.apply({ ...clear, operation: "rename", title: "Old" }, NOW), /ASSISTANT_CONVERSATION_STALE/u);
  assert.equal(historyEditToken(w.history, other, NOW), otherToken);
  assert.equal(w.history.apply({
    ...clear, operation: "rename", title: "Peer", conversationId: other, expectedEditToken: otherToken,
  }, NOW).state, "saved");
  assert.equal(w.history.apply({ ...clear, expectedEditToken: fresh }, NOW).state, "cleared");
});

it("edits a retained chat with a title-only payload and rejects its consent for a recreation", () => {
  const w = world(), conversationId = w.create();
  w.database.prepare("UPDATE assistant_conversations SET payload_json=? WHERE id=?")
    .run(JSON.stringify({ title: "Chat" }), conversationId);
  const migration = SQLITE_MIGRATIONS.find(entry => entry.version === 66);
  assert.ok(migration);
  for (const statement of migration.statements) w.database.exec(statement);
  const clear = { operation: "clear" as const, conversationId, expectedRevision: 1,
    expectedEditToken: historyEditToken(w.history, conversationId, NOW) };
  assert.equal(w.history.apply(clear, NOW).state, "cleared");
  w.history.apply({ operation: "create", conversationId, title: "Chat" }, NOW);
  assert.throws(() => w.history.apply(clear, NOW), /ASSISTANT_CONVERSATION_STALE/u);
});

it("refuses to read or edit a chat whose stored incarnation is missing or malformed", () => {
  const w = world(), conversationId = w.create();
  const rename = { operation: "rename" as const, conversationId, expectedRevision: 1, title: "Renamed",
    expectedEditToken: historyEditToken(w.history, conversationId, NOW) };
  const stored = () => w.database.prepare("SELECT * FROM assistant_conversations").all();
  for (const payload of [{ title: "Chat" }, { title: "Chat", incarnation: null }, { title: "Chat", incarnation: "not-a-uuid" }]) {
    w.database.prepare("UPDATE assistant_conversations SET payload_json=? WHERE id=?").run(JSON.stringify(payload), conversationId);
    const before = stored();
    assert.throws(() => w.history.list(NOW), /incarnation/u);
    assert.throws(() => w.history.conversation(conversationId, NOW), /incarnation/u);
    assert.throws(() => w.history.apply(rename, NOW), /incarnation/u);
    assert.deepEqual(stored(), before);
  }
});

it("refuses old consent for a replacement import with different messages and the same summary", () => {
  const w = world(), conversationId = randomUUID();
  const load = (text: string) => w.history.apply({ operation: "import", conversationId, title: "Chat", draft: "", composer: "", notice: null,
    start: 1, total: 1, messages: [{ messageId: randomUUID(), role: "assistant", text }] }, NOW);
  load("Original");
  const clear = { operation: "clear" as const, conversationId, expectedRevision: 2,
    expectedEditToken: historyEditToken(w.history, conversationId, NOW) };
  w.history.apply(clear, NOW);
  load("Replacement");
  const replacement = w.history.conversation(conversationId, NOW);
  assert.equal(replacement?.revision, 2);
  assert.throws(() => w.history.apply(clear, NOW), /ASSISTANT_CONVERSATION_STALE/u);
  assert.deepEqual(w.history.conversation(conversationId, NOW), replacement);
});

it("tracks repeated replacements through savepoint release and rollback before outer commit", () => {
  const w = world(), conversationId = w.create();
  const token = () => historyEditToken(w.history, conversationId, NOW);
  const clear = (expectedEditToken: string) => w.history.apply({ operation: "clear", conversationId, expectedRevision: 1, expectedEditToken }, NOW);
  const replace = (current: string) => {
    clear(current);
    w.history.apply({ operation: "create", conversationId, title: "Chat" }, NOW);
    assert.throws(() => clear(current), /ASSISTANT_CONVERSATION_STALE/u);
    return token();
  };
  const original = token();
  let abandoned = "";
  const committed = w.outer(() => {
    const pending = replace(original);
    assert.throws(() => w.outer(() => {
      abandoned = replace(pending);
      throw new Error("undo inner");
    }), /undo inner/u);
    assert.equal(token(), pending);
    assert.throws(() => clear(abandoned), /ASSISTANT_CONVERSATION_STALE/u);
    return w.outer(() => replace(pending));
  });
  assert.equal(token(), committed);
  assert.throws(() => clear(original), /ASSISTANT_CONVERSATION_STALE/u);
  assert.equal(clear(committed).state, "cleared");
});

it("keeps committed consent and rejects a replacement summary after outer rollback", () => {
  const w = world(), conversationId = w.create();
  const token = () => historyEditToken(w.history, conversationId, NOW);
  const clear = (expectedEditToken: string) => w.history.apply({ operation: "clear", conversationId, expectedRevision: 1, expectedEditToken }, NOW);
  const original = token();
  let abandoned = "";
  assert.throws(() => w.outer(() => {
    clear(original);
    w.history.apply({ operation: "create", conversationId, title: "Chat" }, NOW);
    abandoned = token();
    throw new Error("undo outer");
  }), /undo outer/u);
  assert.equal(token(), original);
  assert.throws(() => clear(abandoned), /ASSISTANT_CONVERSATION_STALE/u);
  assert.equal(clear(original).state, "cleared");
  w.history.apply({ operation: "create", conversationId, title: "Chat" }, NOW);
  assert.throws(() => clear(abandoned), /ASSISTANT_CONVERSATION_STALE/u);
});

it("keeps consent across peer typeahead and unrelated writes but refuses it after an identical replacement", () => {
  const root = mkdtempSync(join(tmpdir(), "assistant-consent-"));
  try {
    const path = join(root, "chats.sqlite");
    using database = new DatabaseSync(path);
    const seed = world();
    for (const row of seed.database.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid").all()) {
      assert.ok(typeof row.sql === "string");
      database.exec(row.sql);
    }
    const w = assistantM1HistoryFixture({ now: NOW, acceptedAt: LATER }, database);
    const conversationId = w.create(), expectedEditToken = historyEditToken(w.history, conversationId, NOW);
    using peer = new DatabaseSync(path);
    const other = assistantM1HistoryFixture({ now: NOW, acceptedAt: LATER, profileId: w.profileId() }, peer);
    const unrelated = other.create();
    other.history.apply({ operation: "draft", conversationId: unrelated, draft: "Peer draft", composer: "" }, NOW);
    other.history.apply({ operation: "draft", conversationId, draft: "", composer: "" }, NOW);
    assert.equal(historyEditToken(w.history, conversationId, NOW), expectedEditToken);
    const rename = { operation: "rename" as const, conversationId, expectedRevision: 1, expectedEditToken, title: "Reviewed" };
    assert.equal(w.history.apply(rename, NOW).state, "saved");
    const stale = historyEditToken(w.history, conversationId, NOW);
    const clear = { operation: "clear" as const, conversationId, expectedRevision: 2 };
    other.history.apply({ ...clear, expectedEditToken: stale }, NOW);
    other.history.apply({ operation: "create", conversationId, title: "Chat" }, NOW);
    assert.equal(other.history.apply({ ...rename, expectedEditToken: historyEditToken(other.history, conversationId, NOW) }, NOW).state, "saved");
    assert.throws(() => w.history.apply({ ...clear, expectedEditToken: stale }, NOW), /ASSISTANT_CONVERSATION_STALE/u);
    const fresh = historyEditToken(w.history, conversationId, NOW);
    assert.equal(w.history.apply({ ...clear, expectedEditToken: fresh }, NOW).state, "cleared");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("orders selections after a clock regression and includes expired retained selections", () => {
  const w = world(), first = w.create(), second = randomUUID();
  w.history.apply({ operation: "create", conversationId: second, title: "Chat" }, LATER);
  w.history.apply({ operation: "select", conversationId: first, expectedRevision: 1 }, NOW);
  assert.equal(w.restart().list(LATER).selectedId, first);

  const expiry = w.history.list(LATER).chats.find(chat => chat.id === first)?.expiresAt;
  assert.ok(expiry);
  const lastVisible = new Date(Date.parse(expiry) - 1).toISOString();
  w.history.apply({ operation: "select", conversationId: first, expectedRevision: 2 }, lastVisible);
  w.history.apply({ operation: "select", conversationId: first, expectedRevision: 3 }, lastVisible);
  assert.equal(w.restart().list(expiry).selectedId, second);

  w.history.apply({ operation: "select", conversationId: second, expectedRevision: 1 }, expiry);
  const row = w.database.prepare("SELECT selected_at FROM assistant_conversations WHERE id=?").get(second);
  assert.equal(row?.selected_at, new Date(Date.parse(expiry) + 1).toISOString());
  assert.equal(w.restart().list(lastVisible).selectedId, second);
});

it("refuses a new selection when a retained selection in its profile has an invalid timestamp", () => {
  const w = world(), first = w.create(), second = w.create();
  const other = assistantM1HistoryFixture({ now: NOW, acceptedAt: LATER }, w.database);
  w.database.prepare("UPDATE assistant_conversations SET selected_at=? WHERE id=?").run("", first);
  const foreign = other.create();
  assert.equal(other.history.list(NOW).selectedId, foreign);

  const generation = w.generation();
  assert.throws(() => w.history.apply({ operation: "select", conversationId: second, expectedRevision: 1 }, NOW), /selected_at/u);
  assert.throws(() => w.create(), /selected_at/u);
  assert.equal(w.revision(second), 1);
  assert.equal(w.generation(), generation);
});

it("opens a chat of 100 answered turns with as many reads as a chat of one", () => {
  const w = world(), short = w.create(), long = w.create();
  ask(w, short);
  for (let turn = 0; turn < 100; turn += 1) ask(w, long);
  const opened = (id: string) => statements(w, () => assert.ok(w.history.conversation(id, LATER)));
  const replayed = (id: string) => statements(w, () => assert.ok(w.history.replay(id, 201, LATER).length > 0));
  assert.equal(w.history.conversation(long, LATER)?.messages.length, 200);
  assert.deepEqual([opened(long), replayed(long)], [opened(short), replayed(short)]);
});

it("names the files of each turn in the order they were sent", () => {
  const w = world(), conversationId = w.create(), other = w.create();
  const [second, first, last] = ["second.txt", "first.txt", "last.txt"].map(name => stage(w, conversationId, name));
  ask(w, other, [stage(w, other, "other.txt")]);
  ask(w, conversationId, [first, second]);
  ask(w, conversationId);
  ask(w, conversationId, [last]);
  assert.deepEqual(w.history.conversation(conversationId, LATER)?.messages.filter(row => row.kind === "turn").map(row => row.attachments), [
    [{ id: first, name: "first.txt" }, { id: second, name: "second.txt" }], [], [{ id: last, name: "last.txt" }],
  ]);
});

const setJson = (w: World, id: string, path: string, value: string | number) => {
  w.database.exec("DROP TRIGGER IF EXISTS assistant_messages_settle_only");
  w.database.prepare("UPDATE assistant_messages SET payload_json=json_set(payload_json,?,?) WHERE id=?").run(path, value, id);
};
const linkReply = (w: World, replyId: string, messageId: string) => setJson(w, replyId, "$.recording.acceptedMessageId", messageId);
type Turns = Readonly<{ w: World; conversationId: string; first: ReturnType<typeof ask>; second: ReturnType<typeof ask> }>;

it.each([
  ["missing", ({ w, first }: Turns) => linkReply(w, first.replyId, randomUUID())],
  ["in another chat", ({ w, first }: Turns) => linkReply(w, first.replyId, ask(w, w.create()).messageId)],
  ["later than the reply", ({ w, first, second }: Turns) => linkReply(w, first.replyId, second.messageId)],
  ["another reply", ({ w, first, second }: Turns) => linkReply(w, second.replyId, first.replyId)],
  ["still being sent", ({ w, first, second }: Turns) => {
    linkReply(w, second.replyId, first.messageId);
    w.database.prepare(`UPDATE assistant_messages SET delivery='sending',payload_json=json_set(payload_json,'$.recording.usage',json('{"state":"pending"}'))
      WHERE id=?`).run(first.messageId);
  }],
  ["newer than the chat", ({ w, first }: Turns) => setJson(w, first.messageId, "$.recording.acceptedTurn.acceptedRevision", 9000)],
])("refuses a chat whose reply answers a message that is %s", (_, change) => {
  const w = world(), conversationId = w.create();
  const first = ask(w, conversationId), second = ask(w, conversationId);
  assert.ok(w.history.conversation(conversationId, LATER));
  change({ w, conversationId, first, second });
  assert.throws(() => w.history.conversation(conversationId, LATER), /ASSISTANT_CONVERSATION_STALE/u);
});

function filled() {
  const w = world(), full = randomUUID(), rest = randomUUID();
  const base = { operation: "import" as const, draft: "", composer: "", notice: null, start: 1 };
  const rows = (count: number) => Array.from({ length: count }, () => ({ messageId: randomUUID(), role: "assistant" as const, text: "x".repeat(8000) }));
  w.history.apply({ ...base, conversationId: full, title: "A", total: 200, messages: rows(200) }, NOW);
  w.history.apply({ ...base, conversationId: rest, title: "B", total: 49, messages: rows(49) }, NOW);
  return { w, rest, save: (draft: string, composer: string, previous: Readonly<{ previousDigest?: string }> = {}) =>
    w.history.apply({ operation: "draft", conversationId: rest, ...previous, draft, composer }, NOW) };
}

it("saves a draft without holding every stored message, and counts text to the exact limit", () => {
  const { w, rest, save } = filled(), left = ASSISTANT_HISTORY_METADATA_MAX_UNITS - 249 * 8000 - "AB".length;
  const exact = ["😀".repeat(2000), "x".repeat(left - 4000)] as const;
  const read = vi.spyOn(StatementSync.prototype, "all");
  save(...exact);
  assert.equal(read.mock.calls.length, 0);
  read.mockRestore();
  const generation = w.generation();
  const previousDigest = assistantDraftDigest(rest, { draft: exact[0], composer: exact[1] });
  assert.throws(() => save(exact[0], `${exact[1]}x`, { previousDigest }), /ASSISTANT_HISTORY_FULL/u);
  assert.equal(w.generation(), generation);
  const { draft, composer } = w.history.conversation(rest, NOW) ?? assert.fail();
  assert.deepEqual([draft, composer], exact);
});

it("replaces a draft only for the digest of its exact stored text, even after a queue change", () => {
  const w = world(), conversationId = w.create(), other = w.create();
  const pair = { draft: "Résumé 😀", composer: "Typing" }, next = { draft: "Next", composer: "" };
  const previousDigest = assistantDraftDigest(conversationId, pair);
  const canonical = JSON.stringify({ composer: pair.composer, conversationId, draft: pair.draft });
  assert.equal(previousDigest, createHash("sha256").update(canonical).digest("hex"));
  assert.equal(assistantDraftDigest(conversationId, { draft: "", composer: "" }), undefined);

  const save = { operation: "draft" as const, conversationId };
  const refuses = (previous: Readonly<{ previousDigest?: string }>) => {
    const before = w.history.conversation(conversationId, NOW), generation = w.generation();
    assert.throws(() => w.history.apply({ ...save, ...previous, ...next }, NOW), /ASSISTANT_CONVERSATION_STALE/u);
    assert.deepEqual(w.history.conversation(conversationId, NOW), before);
    assert.equal(w.generation(), generation);
  };
  refuses({ previousDigest });
  assert.equal(w.history.apply({ ...save, ...pair }, NOW).state, "saved");
  refuses({});
  refuses({ previousDigest: assistantDraftDigest(conversationId, { draft: pair.composer, composer: pair.draft }) });
  refuses({ previousDigest: assistantDraftDigest(conversationId, { ...pair, composer: "Older" }) });
  refuses({ previousDigest: assistantDraftDigest(conversationId, { ...pair, draft: "Older" }) });
  refuses({ previousDigest: assistantDraftDigest(other, pair) });

  const request = { conversationId, expectedRevision: w.revision(conversationId), messageId: randomUUID(), message: "Queued" };
  assert.equal(w.history.changeQueue({ operation: "enqueue", expectedQueueRevision: 0, request }, NOW, { slug: "gpt-6.1-sol", effort: "medium" }), true);
  assert.equal(w.history.apply({ ...save, previousDigest, ...next }, NOW).state, "saved");
  const { draft, composer } = w.history.conversation(conversationId, NOW) ?? assert.fail();
  assert.deepEqual({ draft, composer }, next);
  assert.equal(w.history.queueView(conversationId, NOW)?.items.length, 1);
});

it("saves no draft while the last stored message cannot be read", () => {
  const w = world(), conversationId = w.create(), { replyId } = ask(w, conversationId);
  w.database.exec("DROP TRIGGER assistant_messages_settle_only");
  w.database.prepare("UPDATE assistant_messages SET payload_json='{}' WHERE id=?").run(replyId);
  assert.throws(() => w.history.apply({ operation: "draft", conversationId, draft: "Next", composer: "" }, LATER));
  assert.deepEqual({ ...w.database.prepare("SELECT draft FROM assistant_conversations WHERE id=?").get(conversationId) }, { draft: "" });
});
