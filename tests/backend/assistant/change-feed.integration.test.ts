import { historyEditToken } from "../../support/helpers/assistant-m1-history-fixture.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createAssistantChangeFeed, reportChainChanges, reportHistoryChanges } from "../../../src/backend/assistant/change-feed.js";
import type { AssistantChainRepository } from "../../../src/backend/storage/sqlite/assistant-chains.js";
import { assistantRunWatchPart, AssistantRunWatchEventSchema } from "../../../src/models/dashboard/assistant.js";
import { aggregateAssistantUsage } from "../../../src/models/dashboard/assistant-usage.js";
import { ASSISTANT_CHANGED_CHATS_MAX } from "../../../src/models/dashboard/subscription.js";
import { ActorIdSchema } from "../../../src/rules/identity/ids.js";
import { assistantDraftDigest } from "../../../src/rules/validation/assistant-draft-digest.js";
import { assistantHistoryServer } from "../../support/helpers/dashboard/assistant-history-server.js";

afterEach(() => { vi.useRealTimers(); });

it("announces changes close together once, within 100 ms", () => {
  vi.useFakeTimers();
  const feed = createAssistantChangeFeed();
  const heard = vi.fn();
  const stop = feed.onChange(heard);
  const chat = randomUUID();
  feed.changed(chat);
  feed.changed(chat);
  expect(heard).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  expect(heard).toHaveBeenCalledTimes(1);
  expect(feed.read()).toMatchObject({ change: 2, chats: [{ id: chat, change: 2 }] });
  feed.changed(chat);
  vi.advanceTimersByTime(100);
  expect(heard).toHaveBeenCalledTimes(2);
  stop();
  feed.changed(chat);
  vi.advanceTimersByTime(100);
  expect(heard).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the most recently changed chats, each with its own number", () => {
  const feed = createAssistantChangeFeed(() => undefined);
  const chats = Array.from({ length: ASSISTANT_CHANGED_CHATS_MAX + 1 }, () => randomUUID());
  for (const chat of chats) feed.changed(chat);
  feed.changed(chats[1]);
  const { chats: kept, change } = feed.read();
  expect(change).toBe(ASSISTANT_CHANGED_CHATS_MAX + 2);
  expect(kept).toHaveLength(ASSISTANT_CHANGED_CHATS_MAX);
  expect(kept.some(({ id }) => id === chats[0])).toBe(false);
  expect(kept.at(-1)).toEqual({ id: chats[1], change });
});

it("reports a created, renamed and deleted chat and stays quiet for a draft", () => {
  const server = assistantHistoryServer();
  try {
    const changed = vi.fn();
    const history = reportHistoryChanges(server.repository, changed);
    const conversationId = randomUUID();
    const created = history.apply({ operation: "create", conversationId, title: "New chat" }, server.now());
    assert.equal(created.state, "saved");
    expect(changed.mock.calls).toEqual([[conversationId]]);
    const initialToken = historyEditToken(history, conversationId, server.now());
    history.apply({ operation: "draft", conversationId, draft: "unsent", composer: "" }, server.now());
    const draftToken = historyEditToken(history, conversationId, server.now());
    expect(draftToken).not.toBe(initialToken);
    const previousDigest = assistantDraftDigest(conversationId, { draft: "unsent", composer: "" });
    history.apply({ operation: "draft", conversationId, previousDigest, draft: "unsent", composer: "typing" }, server.now());
    const expectedEditToken = historyEditToken(history, conversationId, server.now());
    expect(expectedEditToken).not.toBe(draftToken);
    expect(changed).toHaveBeenCalledTimes(1);
    const renamed = history.apply({ operation: "rename", conversationId, expectedRevision: created.revision, expectedEditToken, title: "Renamed" }, server.now());
    assert.equal(renamed.state, "saved");
    expect(changed).toHaveBeenCalledTimes(2);
    assert.equal(history.apply({ operation: "clear", conversationId, expectedRevision: renamed.revision, expectedEditToken: historyEditToken(history, conversationId, server.now()) }, server.now()).state, "cleared");
    expect(changed.mock.calls).toEqual([[conversationId], [conversationId], [conversationId]]);
  } finally { server.close(); }
});

it("reports a new task and each recorded step of it under its chat", () => {
  const conversationId = randomUUID();
  const changed = vi.fn();
  const recordProgress = vi.fn(() => ({ conversationId }));
  const create = vi.fn(() => ({ conversationId }));
  const store = reportChainChanges({ create, recordProgress } as unknown as AssistantChainRepository, changed);
  store.create({ id: randomUUID(), conversationId, operatorId: ActorIdSchema.parse("local-operator"), steps: [] });
  expect(create).toHaveBeenCalledTimes(1);
  expect(changed.mock.calls).toEqual([[conversationId]]);
  changed.mockClear();
  store.recordProgress({ id: randomUUID(), expectedRevision: 1, state: "running" });
  expect(recordProgress).toHaveBeenCalledTimes(1);
  expect(changed.mock.calls).toEqual([[conversationId]]);
});

it("reports a run notice once it is in the chat, not while a reply holds it back", () => {
  const server = assistantHistoryServer();
  try {
    const conversationId = randomUUID();
    const at = server.now();
    server.repository.apply({ operation: "create", conversationId, title: "New chat" }, at);
    const changed = vi.fn();
    const history = reportHistoryChanges(server.repository, changed);
    const event = AssistantRunWatchEventSchema.parse({ id: randomUUID(), conversationId, at, state: "finished", title: "Person Lookup finished",
      target: { kind: "run", runId: randomUUID(), day: at.slice(0, 10), section: "logs" } });
    const part = assistantRunWatchPart(event);
    const turn = server.repository.accept({ conversationId, messageId: randomUUID(), expectedRevision: 1, text: "Hello", modelText: "Hello",
      subjectRef: null, attachments: [], proposalAnswer: null, now: at });
    assert.equal(turn.state, "accepted");
    assert.deepEqual(history.appendRunWatch(event, part, at), { state: "deferred" });
    expect(changed).not.toHaveBeenCalled();
    assert.ok(server.repository.settle(turn, { delivery: "answered", usage: aggregateAssistantUsage([]) }, at));
    assert.deepEqual(history.appendRunWatch(event, part, at), { state: "appended" });
    expect(changed.mock.calls).toEqual([[conversationId]]);
  } finally { server.close(); }
});
