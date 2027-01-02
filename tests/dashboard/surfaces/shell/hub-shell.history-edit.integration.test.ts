// @vitest-environment jsdom
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { act } from "react";
import { expect, it } from "vitest";
import { createAssistantHistory } from "../../../../src/dashboard/surfaces/assistant/assistant-history-model.js";
import { ASSISTANT_FAILURES } from "../../../../src/models/dashboard/assistant.js";
import { assistantDraftDigest } from "../../../../src/rules/validation/assistant-draft-digest.js";
import { captureHistoryEdit } from "../../../support/helpers/dashboard/assistant-history-server.js";
import { CHAT, OTHER, click, confirmEdit, delayedPeerDraft, editEvidence, historyFeed, seedWaiting, setupHistoryShell, shell, typeDraft } from "../../../support/helpers/dashboard/assistant-history-shell.js";

setupHistoryShell();

it.each(["Rename", "Delete"] as const)("pins the other chat's revision when %s opens and requires fresh confirmation after a refresh", async action => {
  const { commands, report } = historyFeed();
  const view = await shell(true, commands);
  const { client, repository, profileId, writes, now } = view.server;
  try {
    const peer = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, profileId, new AbortController().signal);
    const original = await editEvidence(client);
    await click('[aria-label="History"]');
    await click(`[aria-label="${action} chat Other chat"]`);
    await peer.chats.rename(OTHER, "Updated chat", await captureHistoryEdit(peer, OTHER));
    const renamed = await client.assistantConversation(OTHER);
    await client.assistantHistoryWrite({ operation: "local", conversationId: OTHER, expectedRevision: renamed.revision, messageId: randomUUID(), text: "New reply" });
    seedWaiting(view.server, OTHER);
    const updated = await client.assistantConversation(OTHER), queue = repository.queueView(OTHER, now());
    expect(updated.messages).toHaveLength(1);
    expect(queue?.items).toHaveLength(1);
    await act(async () => report(2));
    await view.settle();
    expect(document.querySelector(".hub-history")?.textContent).toContain("Updated chat");

    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    const start = writes.length;
    await confirmEdit(action, "Other chat", "Reviewed chat");
    expect(writes.slice(start)).toEqual([{ ...request, conversationId: OTHER, ...original }]);
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    assert.ok(document.querySelector('[role="dialog"]') === null);
    expect(await client.assistantConversation(OTHER)).toEqual(updated);
    expect(repository.queueView(OTHER, now())).toEqual(queue);
    expect(view.created()).toBe(CHAT);

    const fresh = await editEvidence(client);
    expect(fresh.expectedRevision).toBe(updated.revision);
    await click(`[aria-label="${action} chat Updated chat"]`);
    await confirmEdit(action, "Updated chat", "Reviewed chat");
    expect(writes.slice(start + 1)).toEqual([{ ...request, conversationId: OTHER, ...fresh }]);
    assert.ok(document.querySelector(".hub-history [role=alert]") === null);
    const saved = repository.conversation(OTHER, now());
    if (action === "Rename") {
      expect(saved?.title).toBe("Reviewed chat");
      expect(saved?.messages).toEqual(updated.messages);
      expect(document.querySelector(".hub-history")?.textContent).toContain("Reviewed chat");
    } else {
      expect(saved).toBeUndefined();
      expect(document.querySelector(".hub-history")?.textContent).not.toContain("Updated chat");
    }
  } finally { await view.close(); }
});

it.each([
  ["Rename", "draft"], ["Delete", "draft"], ["Rename", "queue"], ["Delete", "queue"],
] as const)("refuses %s after a peer changes only the %s and accepts fresh confirmation", async (action, changed) => {
  const { commands } = historyFeed();
  const view = await shell(true, commands, changed === "queue" ? OTHER : undefined);
  const { client, repository, writes, now } = view.server;
  const peer = view.connect();
  try {
    const original = await editEvidence(client);
    await click('[aria-label="History"]');
    await click(`[aria-label="${action} chat Other chat"]`);
    if (changed === "draft") {
      expect(await peer.assistantHistoryWrite?.({ operation: "draft", conversationId: OTHER,
        draft: "Peer draft", composer: "Peer composer" })).toEqual({ state: "saved", conversationId: OTHER, revision: original.expectedRevision });
    } else {
      const queue = (await peer.assistantConversation?.(OTHER))?.turnQueue, waiting = queue?.items[0];
      assert.ok(queue && waiting);
      expect(await peer.assistantChangeTurn?.({ operation: "edit", conversationId: OTHER, expectedQueueRevision: queue.revision,
        messageId: waiting.messageId, message: "Peer waiting message" })).toEqual({ state: "updated" });
    }
    const updated = await client.assistantConversation(OTHER), queue = repository.queueView(OTHER, now());
    const fresh = await editEvidence(client);
    expect(fresh.expectedRevision).toBe(original.expectedRevision);
    expect(fresh.expectedEditToken).not.toBe(original.expectedEditToken);
    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    const start = writes.length;
    await confirmEdit(action, "Other chat", "Reviewed chat");
    expect(writes.slice(start)).toEqual([{ ...request, conversationId: OTHER, ...original }]);
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    expect(await client.assistantConversation(OTHER)).toEqual(updated);
    expect(repository.queueView(OTHER, now())).toEqual(queue);
    expect(view.created()).toBe(CHAT);
    assert.ok(document.querySelector('[role="dialog"]') === null);

    await click(`[aria-label="${action} chat Other chat"]`);
    await confirmEdit(action, "Other chat", "Reviewed chat");
    expect(writes.slice(start + 1)).toEqual([{ ...request, conversationId: OTHER, ...fresh }]);
    assert.ok(document.querySelector(".hub-history [role=alert]") === null);
    if (action === "Rename") {
      expect(await client.assistantConversation(OTHER)).toEqual({ ...updated, title: "Reviewed chat", revision: updated.revision + 1 });
      expect(repository.queueView(OTHER, now())).toEqual(queue);
    } else {
      expect(repository.conversation(OTHER, now())).toBeUndefined();
      expect(repository.queueView(OTHER, now())).toBeUndefined();
    }
  } finally { await view.close(); }
});

it.each(["Rename", "Delete"] as const)("waits for the current chat's autosave before opening %s", async action => {
  const hold = Promise.withResolvers<void>();
  let started = false;
  const view = await shell(true, undefined, undefined, {
    draft: async (_input, write) => {
      started = true;
      await hold.promise;
      return write();
    },
  });
  const { client, writes, repository, now } = view.server;
  try {
    const original = await editEvidence(client, CHAT);
    await typeDraft("Keep this draft");
    expect(started).toBe(true);
    if (action === "Delete") {
      await click('#hub-panel-assistant [aria-label="History"]');
      await click('[aria-label="Rename chat Other chat"]');
      assert.ok(document.querySelector('[aria-label="Chat title"]') !== null);
      await click('[role="dialog"] button[type="button"]');
    }
    const selector = action === "Rename" ? "#hub-panel-assistant .hub-chat-title" : '[aria-label="Delete chat Saved chat"]';
    const trigger = document.querySelector<HTMLButtonElement>(selector);
    assert.ok(trigger);
    await act(async () => trigger.focus());
    const start = writes.length;
    await click(selector);
    assert.ok(document.querySelector('[role="dialog"]') === null);
    expect(writes.slice(start)).toEqual([]);
    await act(async () => hold.resolve());
    const fresh = await editEvidence(client, CHAT);
    expect(fresh.expectedRevision).toBe(original.expectedRevision);
    expect(fresh.expectedEditToken).not.toBe(original.expectedEditToken);
    expect((await client.assistantConversation(CHAT)).composer).toBe("Keep this draft");
    await confirmEdit(action, "Saved chat", "Reviewed chat");
    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    expect(writes.slice(start)).toEqual([
      { operation: "draft", conversationId: CHAT, draft: "Keep this draft", composer: "Keep this draft" },
      { ...request, conversationId: CHAT, ...fresh },
    ]);
    if (action === "Rename") {
      expect(await client.assistantConversation(CHAT)).toMatchObject({ title: "Reviewed chat", composer: "Keep this draft" });
      assert.ok(document.activeElement === trigger);
    } else {
      expect(repository.conversation(CHAT, now())).toBeUndefined();
      expect((await client.assistantConversation(OTHER)).title).toBe("Other chat");
    }
  } finally {
    hold.resolve();
    await view.close();
  }
});

it("keeps a peer save when a delayed local draft reaches storage before Delete", async () => {
  await checkPeerDraft("unchanged");
});

it.each(["updated", "updated with queued typing"] as const)("keeps a peer save when a delayed local draft reaches storage before Delete (%s)", async version => {
  await checkPeerDraft(version);
});

async function checkPeerDraft(version: "unchanged" | "updated" | "updated with queued typing") {
  const queued = version === "updated with queued typing";
  const { view, peer, peerDraft, release, refuse } = await delayedPeerDraft(queued);
  const { client, writes } = view.server;
  try {
    const { field, saved, start, local, started, dialog, result } = await refuse();
    expect(started).toBe(true);
    assert.ok(dialog === null);
    expect(result).toMatchObject({ state: "saved" });
    assert.ok(document.querySelector('[role="dialog"]') === null);
    expect(document.querySelector("#hub-shell-assistant")?.textContent).toContain("Chat not saved");
    expect(await client.assistantConversation(CHAT)).toEqual(saved);
    expect(field.value).toBe(local);
    await click(queued ? '[aria-label="Rename chat Saved chat"]' : '[aria-label="Delete chat Saved chat"]');
    assert.ok(document.querySelector('[role="dialog"]') === null);
    expect(writes.slice(start)).toEqual([peerDraft, { operation: "draft", conversationId: CHAT, draft: "Local text", composer: "Local text" }]);
    expect(await client.assistantConversation(CHAT)).toMatchObject({ draft: peerDraft.draft, composer: peerDraft.composer });
    expect(field.value).toBe(local);
    await click(".hub-chat-open:not([aria-current])");
    const reviewed = version !== "unchanged" ? { draft: "Updated draft", composer: "Updated composer" }
      : { draft: peerDraft.draft, composer: peerDraft.composer };
    if (version !== "unchanged") {
      expect(await peer.assistantHistoryWrite?.({ ...peerDraft, ...reviewed, previousDigest: assistantDraftDigest(CHAT, peerDraft) }))
        .toMatchObject({ state: "saved" });
    }
    await click('#hub-panel-assistant [aria-label="History"]');
    const target = ".hub-chat-open:not([aria-current])";
    expect(document.querySelector(target)?.textContent).toContain("Replace unsaved text with saved text");
    const beforeReturn = writes.length;
    await click(target);
    expect(writes.slice(beforeReturn)).toEqual([{ operation: "select", conversationId: CHAT, expectedRevision: saved.revision }]);
    const restored = document.querySelector<HTMLTextAreaElement>('#hub-panel-assistant textarea[name="message"]');
    assert.ok(restored !== null);
    expect(restored.value).toBe(reviewed.composer);
    expect(document.querySelector("#hub-shell-assistant")?.textContent).not.toContain("Chat not saved");
    expect(await client.assistantConversation(CHAT)).toMatchObject(reviewed);
    await finishPeerDraft(view.server, reviewed);
  } finally {
    release.resolve();
    await view.close();
  }
}

async function finishPeerDraft({ client, writes }: Awaited<ReturnType<typeof shell>>["server"], reviewed: { draft: string; composer: string }) {
  const beforeTyping = writes.length;
  await typeDraft("Reviewed text");
  expect(writes.slice(beforeTyping)).toEqual([{
    operation: "draft", conversationId: CHAT, previousDigest: assistantDraftDigest(CHAT, reviewed),
    draft: "Reviewed text", composer: "Reviewed text",
  }]);
  expect((await client.assistantConversation(CHAT)).composer).toBe("Reviewed text");
  await click('#hub-panel-assistant [aria-label="History"]');
  await click('[aria-label="Delete chat Saved chat"]');
  assert.ok(document.querySelector('[role="dialog"]') === null);
  await click('[aria-label="Delete chat Saved chat"]');
  assert.ok(document.querySelector('[role="dialog"]') !== null);
  expect(writes.filter(write => write.operation === "clear")).toEqual([]);
  const evidence = await editEvidence(client, CHAT);
  await confirmEdit("Delete", "Saved chat", "");
  expect(writes.filter(write => write.operation === "clear")).toEqual([{ operation: "clear", conversationId: CHAT, ...evidence }]);
}

it.each(["save fails", "peer updates", "operator types again", "save fails after newer typing"] as const)("leaves confirmation closed when the pending draft %s", async outcome => {
  const hold = Promise.withResolvers<void>(), checking = Promise.withResolvers<void>();
  const failed = outcome === "save fails" || outcome === "save fails after newer typing";
  const typedAgain = outcome === "operator types again" || outcome === "save fails after newer typing";
  let started = false, delayDetail = false;
  const view = await shell(true, undefined, undefined, {
    detail: async (id, response) => {
      if (delayDetail && id === CHAT) await checking.promise;
      return response;
    },
    draft: async (input, write) => {
      const response = await write();
      started = true;
      await hold.promise;
      if (failed && input.composer === "First draft") throw Error("Synthetic lost draft response");
      return response;
    },
  });
  const { client, writes } = view.server;
  try {
    const field = await typeDraft("First draft");
    expect(started).toBe(true);
    await click("#hub-panel-assistant .hub-chat-title");
    assert.ok(document.querySelector('[role="dialog"]') === null);
    if (outcome === "peer updates") {
      const result = await client.assistantHistoryWrite({ operation: "draft", conversationId: CHAT, previousDigest: assistantDraftDigest(CHAT, { draft: "First draft", composer: "First draft" }),
        draft: "Peer text", composer: "Peer text" });
      expect(result.state).toBe("saved");
      delayDetail = true;
    }
    if (typedAgain) await typeDraft("Later draft");
    const requestCount = writes.length;
    await act(async () => hold.resolve());
    assert.ok(document.querySelector('[role="dialog"]') === null);
    const next = typedAgain ? "Later draft" : "First draft";
    expect(field.value).toBe(next);
    expect((await client.assistantConversation(CHAT)).composer).toBe(outcome === "peer updates" ? "Peer text" : failed ? "First draft" : next);
    expect(writes.slice(requestCount)).toEqual(outcome === "operator types again"
      ? [{ operation: "draft", conversationId: CHAT, previousDigest: assistantDraftDigest(CHAT, { draft: "First draft", composer: "First draft" }), draft: next, composer: next }] : []);
    if (failed) {
      expect(document.querySelector("#hub-panel-assistant")?.textContent).toContain("Chat not saved");
      await click("#hub-panel-assistant .hub-chat-title");
      assert.ok(document.querySelector('[role="dialog"]') === null);
      expect(writes.slice(requestCount)).toEqual([]);
      if (typedAgain) {
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
        expect(field.value).toBe("Later draft");
        expect(writes.slice(requestCount)).toEqual([]);
      }
      await typeDraft("Recovered text");
      expect(writes.slice(requestCount)).toEqual([{ operation: "draft", conversationId: CHAT,
        previousDigest: assistantDraftDigest(CHAT, { draft: "First draft", composer: "First draft" }), draft: "Recovered text", composer: "Recovered text" }]);
      expect((await client.assistantConversation(CHAT)).composer).toBe("Recovered text");
      await click("#hub-panel-assistant .hub-chat-title");
      assert.ok(document.querySelector('[role="dialog"]') !== null);
      await confirmEdit("Rename", "Saved chat", "Recovered chat");
      expect((await client.assistantConversation(CHAT)).title).toBe("Recovered chat");
    }
    if (outcome === "peer updates") {
      await act(async () => checking.resolve());
      expect(field.value).toBe("Peer text");
      expect(writes.slice(requestCount)).toEqual([]);
      const fresh = await editEvidence(client, CHAT);
      await click("#hub-panel-assistant .hub-chat-title");
      await confirmEdit("Rename", "Saved chat", "Reviewed chat");
      expect(writes.slice(requestCount)).toEqual([{ operation: "rename", conversationId: CHAT, title: "Reviewed chat", ...fresh }]);
    }
  } finally {
    hold.resolve();
    checking.resolve();
    await view.close();
  }
});

it.each(["Rename", "Delete"] as const)("opens %s on the first click after displaying this window's reply in a named chat", async action => {
  const view = await shell(true, undefined, undefined, { answerSend: true });
  const { client, writes, repository, now } = view.server;
  try {
    const before = await editEvidence(client, CHAT);
    await typeDraft("What can I do here?");
    await click('[aria-label="Send message"]');
    expect(document.querySelector('[role="log"]')?.textContent).toContain("Ready to help.");
    const displayed = await client.assistantConversation(CHAT);
    expect(displayed.messages).toHaveLength(2);
    const fresh = await editEvidence(client, CHAT);
    expect(fresh.expectedRevision).toBeGreaterThan(before.expectedRevision);
    await click('#hub-panel-assistant [aria-label="History"]');
    const start = writes.length;
    await click(`[aria-label="${action} chat Saved chat"]`);
    assert.ok(document.querySelector('[role="dialog"]') !== null);
    assert.ok(document.querySelector(".hub-history [role=alert]") === null);
    expect(writes.slice(start)).toEqual([]);
    await confirmEdit(action, "Saved chat", "Reviewed chat");
    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    expect(writes.slice(start)).toEqual([{ ...request, conversationId: CHAT, ...fresh }]);
    if (action === "Rename") {
      expect(await client.assistantConversation(CHAT)).toEqual({ ...displayed, title: "Reviewed chat", revision: displayed.revision + 1 });
    } else expect(repository.conversation(CHAT, now())).toBeUndefined();
  } finally { await view.close(); }
});

it("requires a fresh Delete choice when a peer turn follows this window's reply", async () => {
  const view = await shell(true, undefined, undefined, { answerSend: true });
  const { client, writes } = view.server, peer = view.connect();
  try {
    await typeDraft("What can I do here?");
    await click('[aria-label="Send message"]');
    expect(document.querySelector('[role="log"]')?.textContent).toContain("Ready to help.");
    const shown = await peer.assistantConversation?.(CHAT);
    assert.ok(shown?.turnQueue);
    expect(await peer.assistantChangeTurn?.({ operation: "enqueue", expectedQueueRevision: shown.turnQueue.revision, request: {
      conversationId: CHAT, expectedRevision: shown.revision, messageId: randomUUID(), message: "What changed in this window?",
    } })).toEqual({ state: "updated" });
    const saved = await client.assistantConversation(CHAT);
    expect(saved.messages).toHaveLength(4);
    await click('#hub-panel-assistant [aria-label="History"]');
    const start = writes.length;
    await click('[aria-label="Delete chat Saved chat"]');
    assert.ok(document.querySelector('[role="dialog"]') === null);
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    expect(writes.slice(start)).toEqual([]);
    expect(await client.assistantConversation(CHAT)).toEqual(saved);
  } finally { await view.close(); }
});

it.each(["saved", "uncertain"] as const)("requires a saved coalesced composer clear before automatic naming when the clear is %s", async outcome => {
  const holdDraft = Promise.withResolvers<void>(), holdClear = Promise.withResolvers<void>();
  let clearing = false;
  const view = await shell(true, undefined, undefined, {
    title: "New chat",
    draft: async (input, write) => {
      if (input.composer !== "") {
        await holdDraft.promise;
        return write();
      }
      const response = await write();
      clearing = true;
      await holdClear.promise;
      if (outcome === "uncertain") throw Error("Synthetic lost composer clear response");
      return response;
    },
  });
  const { client, writes } = view.server;
  try {
    const title = "What can I do here?";
    const field = await typeDraft(title);
    const start = writes.length;
    await click('[aria-label="Send message"]');
    expect(document.querySelector('[role="log"]')?.textContent).toContain("Ready to help.");
    expect(field.value).toBe("");
    expect(writes.slice(start)).toEqual([]);
    await act(async () => holdDraft.resolve());
    expect(clearing).toBe(true);
    const fresh = await editEvidence(client, CHAT);
    const saved = await client.assistantConversation(CHAT);
    expect(saved).toMatchObject({ title: "New chat", composer: "" });
    expect(saved.messages).toHaveLength(2);
    expect(document.querySelector(".hub-chat-title")?.textContent).toBe("New chat");
    await act(async () => holdClear.resolve());
    const expected = [
      { operation: "draft", conversationId: CHAT, draft: title, composer: title },
      { operation: "draft", conversationId: CHAT, previousDigest: assistantDraftDigest(CHAT, { draft: title, composer: title }), draft: title, composer: "" },
    ];
    if (outcome === "saved") {
      expect(writes.slice(start)).toEqual([...expected, { operation: "rename", conversationId: CHAT, title, ...fresh }]);
      expect(await client.assistantConversation(CHAT)).toEqual({ ...saved, title, revision: saved.revision + 1 });
      expect(document.querySelector(".hub-chat-title")?.textContent).toBe(title);
    } else {
      expect(document.querySelector("#hub-panel-assistant")?.textContent).toContain("Chat not saved");
      expect(document.querySelector(".hub-chat-title")?.textContent).toBe("New chat");
      expect(await client.assistantConversation(CHAT)).toEqual(saved);
      await view.settle();
      expect(writes.slice(start)).toEqual(expected);
    }
  } finally {
    holdDraft.resolve();
    holdClear.resolve();
    await view.close();
  }
});

it("refreshes automatic naming after newer typing without repeating the rename", async () => {
  const release = Promise.withResolvers<void>();
  let renamed = false, held = false;
  const view = await shell(true, undefined, undefined, {
    title: "New chat",
    editReceipt: (_, response) => {
      renamed = true;
      return response;
    },
    detail: async (id, response) => {
      if (id === CHAT && renamed && !held) {
        held = true;
        await release.promise;
      }
      return response;
    },
  });
  const { client, writes } = view.server;
  try {
    const title = "What can I do here?";
    await typeDraft(title);
    await click('[aria-label="Send message"]');
    expect(held).toBe(true);
    expect((await client.assistantConversation(CHAT)).title).toBe(title);
    const field = await typeDraft("Next question");
    const saved = await client.assistantConversation(CHAT);
    expect(saved.composer).toBe("Next question");
    const start = writes.length;
    await act(async () => release.resolve());
    await view.settle();
    expect(field.value).toBe("Next question");
    expect(document.querySelector(".hub-chat-title")?.textContent).toBe(title);
    expect(writes.slice(start)).toEqual([]);
    await click("#hub-panel-assistant .hub-chat-title");
    assert.ok(document.querySelector('[role="dialog"]') !== null);
    expect(await client.assistantConversation(CHAT)).toEqual(saved);
    expect(writes.slice(start)).toEqual([]);
  } finally {
    release.resolve();
    await view.close();
  }
});

it("keeps a saved composer when an equal-revision detail read settles late", async () => {
  const release = Promise.withResolvers<void>();
  let armed = false, held = false;
  const view = await shell(true, undefined, CHAT, {
    detail: async (id, response) => {
      if (id === CHAT && armed) {
        armed = false;
        held = true;
        await release.promise;
      }
      return response;
    },
  });
  const { client, writes } = view.server;
  try {
    armed = true;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(held).toBe(true);
    const original = await editEvidence(client, CHAT);
    const field = await typeDraft("Saved while the read waited");
    const saved = await editEvidence(client, CHAT);
    expect(saved.expectedRevision).toBe(original.expectedRevision);
    expect(saved.expectedEditToken).not.toBe(original.expectedEditToken);
    await act(async () => release.resolve());
    expect(field.value).toBe("Saved while the read waited");
    const count = writes.length;
    await click("#hub-panel-assistant .hub-chat-title");
    await confirmEdit("Rename", "Saved chat", "Reviewed chat");
    expect(writes.slice(count)).toEqual([{ operation: "rename", conversationId: CHAT, title: "Reviewed chat", ...saved }]);
    expect((await client.assistantConversation(CHAT)).composer).toBe("Saved while the read waited");
  } finally {
    release.resolve();
    await view.close();
  }
});

it("releases the failed draft notice only after the list verifies a peer deletion", async () => {
  const view = await shell(true, undefined, undefined, {
    draft: async (input, write) => {
      const response = await write();
      if (input.conversationId === CHAT) throw Error("Synthetic lost draft response");
      return response;
    },
  });
  const { client, writes } = view.server;
  const panel = () => document.querySelector("#hub-panel-assistant");
  try {
    await typeDraft("Draft with a lost response");
    expect(panel()?.textContent).toContain("Chat not saved");
    await click('#hub-panel-assistant [aria-label="History"]');
    await click(".hub-chat-open:not([aria-current])");
    await typeDraft("A different chat saved");
    expect(panel()?.textContent).toContain("Chat not saved");
    expect((await client.assistantConversation(OTHER)).composer).toBe("A different chat saved");
    const peer = view.connect(), at = await editEvidence(client, CHAT);
    expect(await peer.assistantHistoryWrite?.({ operation: "clear", conversationId: CHAT, ...at })).toMatchObject({ state: "cleared" });
    expect(panel()?.textContent).toContain("Chat not saved");
    const count = writes.length;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await view.settle();
    expect(panel()?.textContent).not.toContain("Chat not saved");
    expect(writes.slice(count)).toEqual([]);
    await click('#hub-panel-assistant [aria-label="History"]');
    expect(document.querySelector(".hub-history")?.textContent).not.toContain("Saved chat");
  } finally { await view.close(); }
});

it.each(["peer draft", "local typing"] as const)("requires coherent detail and a fresh confirmation after %s during refresh", async source => {
  const release = Promise.withResolvers<void>();
  let armed = false, held = false;
  const view = await shell(true, undefined, CHAT, {
    detail: async (id, response) => {
      if (id === CHAT && armed) {
        armed = false;
        held = true;
        await release.promise;
      }
      return response;
    },
  });
  const { client, repository, now, writes } = view.server, peer = view.connect();
  try {
    const field = document.querySelector<HTMLTextAreaElement>('#hub-panel-assistant textarea[name="message"]');
    assert.ok(field);
    const original = await editEvidence(client, CHAT);
    await click('#hub-panel-assistant [aria-label="History"]');
    const remove = '[aria-label="Delete chat Saved chat"]';
    await click(remove);
    const queue = repository.queueView(CHAT, now()), waiting = queue?.items[0];
    assert.ok(queue && waiting);
    expect(await peer.assistantChangeTurn?.({ operation: "edit", conversationId: CHAT, expectedQueueRevision: queue.revision,
      messageId: waiting.messageId, message: "Peer waiting message" })).toEqual({ state: "updated" });
    armed = true;
    const count = writes.length;
    await click('[role="dialog"] button[type="submit"]');
    expect(held).toBe(true);
    await click('[role="dialog"] button[type="button"]');
    await click(remove);
    assert.ok(document.querySelector('[role="dialog"]') === null);
    const text = source === "local typing" ? "Local follow-up" : "Peer composer";
    const draft = { operation: "draft", conversationId: CHAT, draft: text, composer: text } as const;
    if (source === "local typing") {
      await click('#hub-shell-assistant > header [aria-label="History"]');
      await typeDraft(text);
      await click('#hub-panel-assistant [aria-label="History"]');
    } else {
      expect(await peer.assistantHistoryWrite?.(draft)).toMatchObject({ state: "saved" });
    }
    const fresh = await editEvidence(client, CHAT);
    await act(async () => release.resolve());
    expect(field.value).toBe(source === "local typing" ? text : "");
    expect(writes.slice(count)).toEqual([{ operation: "clear", conversationId: CHAT, ...original }, draft]);

    await click(remove);
    assert.ok(document.querySelector('[role="dialog"]') === null);
    expect(field.value).toBe(text);
    expect(document.querySelector('[data-assistant-queued]')?.textContent).toContain("Peer waiting message");
    expect(writes.slice(count + 2)).toEqual([]);
    await click(remove);
    await confirmEdit("Delete", "Saved chat", "");
    expect(writes.slice(count + 2)).toEqual([{ operation: "clear", conversationId: CHAT, ...fresh }]);
    expect(repository.conversation(CHAT, now())).toBeUndefined();
  } finally {
    release.resolve();
    await view.close();
  }
});
