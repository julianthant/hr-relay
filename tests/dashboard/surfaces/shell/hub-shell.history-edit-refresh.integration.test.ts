// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { assistantNeeds } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { ASSISTANT_FAILURES } from "../../../../src/models/dashboard/assistant.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { assistantDraftDigest } from "../../../../src/rules/validation/assistant-draft-digest.js";
import { CHAT, OTHER, click, confirmEdit, delayedPeerDraft, editEvidence, historyFeed, seedWaiting, setupHistoryShell, shell, typeDraft } from "../../../support/helpers/dashboard/assistant-history-shell.js";

setupHistoryShell();

const history = '#hub-panel-assistant [aria-label="History"]';

it.each([
  ["Rename", "selected"], ["Delete", "selected"], ["Rename", "away"], ["Delete", "away"],
] as const)("opens %s immediately for a previously unopened conversation with messages (%s)", async (action, state) => {
  const view = await shell(true, undefined, undefined, { answeredOther: true });
  const { client, writes } = view.server;
  try {
    expect(view.created()).toBe(CHAT);
    const before = await editEvidence(client);
    await click(history);
    await click(".hub-chat-open:not([aria-current])");
    expect(document.querySelector('[role="log"]')?.textContent).toContain("Ready to help.");
    const selected = await editEvidence(client);
    expect(selected.expectedRevision).toBe(before.expectedRevision + 1);
    expect(selected.expectedEditToken).not.toBe(before.expectedEditToken);
    await click(history);
    if (state === "away") {
      await click(".hub-chat-open:not([aria-current])");
      expect(view.created()).toBe(CHAT);
      await click(history);
    }
    const title = (await client.assistantConversation(OTHER)).title;
    const start = writes.length;
    await click(`[aria-label="${action} chat ${title}"]`);
    expect(writes.slice(start)).toEqual([]);
    assert.ok(document.querySelector(".hub-history [role=alert]") === null);
    await confirmEdit(action, title, "Reviewed chat");
    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    expect(writes.slice(start)).toEqual([{ ...request, conversationId: OTHER, ...selected }]);
  } finally { await view.close(); }
});

async function switchAway(): Promise<void> {
  await click(history);
  await click(".hub-chat-open:not([aria-current])");
  expect(document.querySelector(".hub-chat-title")?.textContent).toBe("Other chat");
}

async function switchChats(whileAway?: () => Promise<void>): Promise<void> {
  await switchAway();
  await whileAway?.();
  await click(history);
  await click(".hub-chat-open:not([aria-current])");
  expect(document.querySelector(".hub-chat-title")?.textContent).toBe("Saved chat");
}

it.each(["empty", "locally saved"] as const)("shows the peer composer on returning to a previously %s chat", async initial => {
  const view = await shell(true, undefined, undefined, {});
  const { client, writes } = view.server, peer = view.connect();
  try {
    const local = { draft: "Local text", composer: "Local text" };
    if (initial === "locally saved") {
      await typeDraft(local.composer);
      expect(await client.assistantConversation(CHAT)).toMatchObject(local);
    }
    const saved = { draft: "Peer draft", composer: "Peer composer" };
    const beforeSwitch = writes.length;
    await switchChats(async () => {
      const previous = initial === "locally saved" ? { previousDigest: assistantDraftDigest(CHAT, local) } : {};
      expect(await peer.assistantHistoryWrite?.({ operation: "draft", conversationId: CHAT, ...previous, ...saved }))
        .toMatchObject({ state: "saved" });
    });
    const field = document.querySelector<HTMLTextAreaElement>('#hub-panel-assistant textarea[name="message"]');
    assert.ok(field !== null);
    expect(field.value).toBe(saved.composer);
    expect(writes.slice(beforeSwitch)).toMatchObject([
      { operation: "select", conversationId: OTHER },
      { operation: "draft", conversationId: CHAT, ...saved },
      { operation: "select", conversationId: CHAT },
    ]);
    expect(await client.assistantConversation(CHAT)).toMatchObject(saved);
    const start = writes.length;
    const next = { draft: "Peer composer!", composer: "Peer composer!" };
    await typeDraft(next.composer);
    expect(writes.slice(start)).toEqual([{ operation: "draft", conversationId: CHAT, previousDigest: assistantDraftDigest(CHAT, saved), ...next }]);
    expect(await client.assistantConversation(CHAT)).toMatchObject(next);
  } finally { await view.close(); }
});

it.each(["empty", "locally saved"] as const)("refuses a newer detail on return to a previously %s chat until the operator retries", async initial => {
  const view = await shell(true, undefined, undefined, {});
  const { client, writes } = view.server, peer = view.connect();
  const release = Promise.withResolvers<void>();
  const list = client.assistantHistory.bind(client), detail = client.assistantConversation.bind(client);
  const summary = vi.spyOn(client, "assistantHistory"), transcript = vi.spyOn(client, "assistantConversation");
  try {
    const local = { draft: "Local text", composer: "Local text" };
    if (initial === "locally saved") await typeDraft(local.composer);
    await switchAway();
    await click(history);
    const start = writes.length;
    const listed = Promise.withResolvers<Awaited<ReturnType<typeof list>>>();
    summary.mockImplementationOnce(async signal => {
      const snapshot = await list(signal);
      listed.resolve(snapshot);
      return snapshot;
    });
    transcript.mockImplementationOnce(async (id, signal) => {
      await release.promise;
      return detail(id, signal);
    });
    await click(".hub-chat-open:not([aria-current])");
    const row = (await listed.promise).chats.find(chat => chat.id === CHAT);
    assert.ok(row);
    const rename = { operation: "rename", conversationId: CHAT, title: "Peer title",
      expectedRevision: row.revision, expectedEditToken: row.editToken } as const;
    const saved = { draft: "Peer draft", composer: "Peer composer" };
    const draft = { operation: "draft", conversationId: CHAT, ...saved,
      ...(initial === "locally saved" ? { previousDigest: assistantDraftDigest(CHAT, local) } : {}) } as const;
    expect(await peer.assistantHistoryWrite?.(rename)).toMatchObject({ state: "saved" });
    expect(await peer.assistantHistoryWrite?.(draft)).toMatchObject({ state: "saved" });
    await act(async () => release.resolve());
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
    expect(document.querySelector(".hub-chat-open[aria-current]")?.textContent).toContain("Other chat");
    expect(writes.slice(start)).toEqual([{ operation: "select", conversationId: CHAT, expectedRevision: row.revision - 1 }, rename, draft]);
    expect(await detail(CHAT)).toMatchObject({ ...saved, title: "Peer title", revision: row.revision + 1 });
    await click(".hub-chat-open:not([aria-current])");
    expect(document.querySelector(".hub-chat-title")?.textContent).toBe("Peer title");
    const field = document.querySelector<HTMLTextAreaElement>('#hub-panel-assistant textarea[name="message"]');
    assert.ok(field !== null);
    expect(field.value).toBe(saved.composer);
    expect(writes.slice(start + 3)).toEqual([{ operation: "select", conversationId: CHAT, expectedRevision: row.revision + 1 }]);
    await click(history);
    await click('[aria-label="Delete chat Peer title"]');
    assert.ok(document.querySelector('[role="dialog"]') === null);
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    expect(writes.slice(start + 4)).toEqual([]);
  } finally {
    release.resolve();
    summary.mockRestore();
    transcript.mockRestore();
    await view.close();
  }
});

it.each(["empty", "locally saved"] as const)("saves the first edit after a refused return to a previously %s chat that a peer selected", async initial => {
  const view = await shell(true, undefined, undefined, {});
  const { client, writes } = view.server, peer = view.connect();
  try {
    const local = { draft: "Local text", composer: "Local text" }, saved = { draft: "Peer draft", composer: "Peer composer" };
    if (initial === "locally saved") await typeDraft(local.composer);
    await switchAway();
    await click(history);
    await view.settle();
    const { expectedRevision } = await editEvidence(client, CHAT), start = writes.length, target = ".hub-chat-open:not([aria-current])";
    const select = { operation: "select", conversationId: CHAT, expectedRevision } as const;
    const draft = { operation: "draft", conversationId: CHAT, ...saved, ...(initial === "locally saved" ? { previousDigest: assistantDraftDigest(CHAT, local) } : {}) } as const;
    for (const write of [select, draft]) expect(await peer.assistantHistoryWrite?.(write)).toMatchObject({ state: "saved" });
    await click(target);
    await view.settle();
    expect(view.created()).toBe(CHAT);
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    expect(document.querySelector(".hub-chat-open[aria-current]")?.textContent).toContain("Other chat");
    await click(target);
    expect(document.querySelector(".hub-chat-title")?.textContent).toBe("Saved chat");
    expect(document.querySelector<HTMLTextAreaElement>('textarea[name="message"]')?.value).toBe(saved.composer);
    const next = { draft: "Peer composer!", composer: "Peer composer!" };
    await typeDraft(next.composer);
    expect(writes.slice(start)).toEqual([select, draft, select, { ...select, expectedRevision: expectedRevision + 1 },
      { operation: "draft", conversationId: CHAT, previousDigest: assistantDraftDigest(CHAT, saved), ...next }]);
    expect(await client.assistantConversation(CHAT)).toMatchObject(next);
    expect(document.querySelector("#hub-shell-assistant")?.textContent).not.toContain("Chat not saved");
  } finally { await view.close(); }
});

it("keeps the local draft when a peer saves during the replacement read", async () => {
  const hold = Promise.withResolvers<void>();
  let pause = false, held = false;
  const { view, peer, peerDraft, release, refuse } = await delayedPeerDraft(true, async (id, response) => {
    if (pause && id === CHAT && !held) {
      held = true;
      await hold.promise;
    }
    return response;
  });
  const { client, writes } = view.server;
  try {
    const { saved } = await refuse();
    await click('[aria-label="Rename chat Saved chat"]');
    await click(".hub-chat-open:not([aria-current])");
    await click(history);
    const target = ".hub-chat-open:not([aria-current])";
    expect(document.querySelector(target)?.textContent).toContain("Replace unsaved text with saved text");
    pause = true;
    const start = writes.length;
    await click(target);
    expect(held).toBe(true);
    const previousDigest = assistantDraftDigest(CHAT, peerDraft);
    const changed = { ...peerDraft, previousDigest, draft: "New draft", composer: "New composer" };
    expect(await peer.assistantHistoryWrite?.(changed)).toMatchObject({ state: "saved" });
    await act(async () => hold.resolve());
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    expect(document.querySelector(".hub-chat-open[aria-current]")?.textContent).toContain("Other chat");
    expect(document.querySelector(target)?.textContent).toContain("Replace unsaved text with saved text");
    expect(await client.assistantConversation(CHAT)).toMatchObject({ draft: changed.draft, composer: changed.composer });
    await click(target);
    expect(document.querySelector<HTMLTextAreaElement>('textarea[name="message"]')?.value).toBe(changed.composer);
    expect(writes.slice(start)).toEqual([
      { operation: "select", conversationId: CHAT, expectedRevision: saved.revision },
      changed,
      { operation: "select", conversationId: CHAT, expectedRevision: saved.revision + 1 },
    ]);
  } finally {
    hold.resolve();
    release.resolve();
    await view.close();
  }
});

it("keeps a newer proposal count during replacement verification", async () => {
  const { commands, report } = historyFeed(), hold = Promise.withResolvers<void>();
  let reads = 0, replacing = false;
  const { view, peerDraft, release, refuse } = await delayedPeerDraft(true, async (id, response) => {
    if (replacing && id === CHAT && ++reads === 2) await hold.promise;
    return response;
  }, commands);
  const { client, writes } = view.server;
  const list = client.assistantHistory.bind(client);
  const summary = vi.spyOn(client, "assistantHistory");
  try {
    const { saved } = await refuse();
    await click('[aria-label="Rename chat Saved chat"]');
    await click(".hub-chat-open:not([aria-current])");
    await click(history);
    const target = ".hub-chat-open:not([aria-current])";
    expect(document.querySelector(target)?.textContent).toContain("Replace unsaved text with saved text");
    const start = writes.length, needs = assistantNeeds.get();
    replacing = true;
    await click(target);
    expect(reads).toBe(2);
    summary.mockImplementationOnce(async signal => ({ ...await list(signal), needsYou: 1 }));
    await act(async () => report(2));
    await view.settle();
    expect(assistantNeeds.get()).toBe(needs + 1);
    await act(async () => hold.resolve());
    await view.settle();
    expect(assistantNeeds.get()).toBe(needs + 1);
    expect(document.querySelector<HTMLTextAreaElement>('textarea[name="message"]')?.value).toBe(peerDraft.composer);
    expect(await client.assistantConversation(CHAT)).toMatchObject({ draft: peerDraft.draft, composer: peerDraft.composer });
    expect(writes.slice(start)).toEqual([{ operation: "select", conversationId: CHAT, expectedRevision: saved.revision }]);
  } finally {
    hold.resolve();
    release.resolve();
    summary.mockRestore();
    await view.close();
    assistantNeeds.reportProposals(0);
  }
});

it.each(["unchecked", "typed again"] as const)("keeps %s local text on return without offering replacement", async scenario => {
  const { view, peerDraft, release, refuse } = await delayedPeerDraft(true);
  const { client, writes } = view.server;
  try {
    const { local, saved } = await refuse();
    const other = await client.assistantConversation(OTHER);
    const start = writes.length;
    if (scenario === "typed again") {
      await click('[aria-label="Rename chat Saved chat"]');
      await click(history);
      await typeDraft("Newest text");
      await view.settle();
      await click(history);
    }
    await click(".hub-chat-open:not([aria-current])");
    await click(history);
    const target = ".hub-chat-open:not([aria-current])";
    expect(document.querySelector(target)?.textContent).not.toContain("Replace unsaved text");
    await click(target);
    expect(document.querySelector<HTMLTextAreaElement>('textarea[name="message"]')?.value).toBe(scenario === "typed again" ? "Newest text" : local);
    expect(document.querySelector("#hub-shell-assistant")?.textContent).toContain("Chat not saved");
    expect(await client.assistantConversation(CHAT)).toMatchObject({ draft: peerDraft.draft, composer: peerDraft.composer });
    expect(writes.slice(start)).toEqual([
      { operation: "select", conversationId: OTHER, expectedRevision: other.revision },
      { operation: "select", conversationId: CHAT, expectedRevision: saved.revision },
    ]);
  } finally {
    release.resolve();
    await view.close();
  }
});

it("keeps the sample composer disabled across chat switches without writing", async () => {
  const view = await shell(true, undefined, undefined, { sample: true });
  try {
    const start = view.server.writes.length;
    const field = () => document.querySelector<HTMLTextAreaElement>('#hub-panel-assistant textarea[name="message"]');
    expect(field()?.disabled).toBe(true);
    await switchChats(async () => { expect(field()?.disabled).toBe(true); });
    expect(field()?.disabled).toBe(true);
    expect(view.server.writes.slice(start)).toEqual([]);
  } finally { await view.close(); }
});

it("keeps newer typing when a pending draft is refused after return", async () => {
  const hold = Promise.withResolvers<void>();
  const view = await shell(true, undefined, undefined, {
    draft: async (input, write) => {
      if (input.composer === "First") await hold.promise;
      return write();
    },
  });
  const { client, writes } = view.server, peer = view.connect();
  try {
    const start = writes.length;
    const saved = { draft: "Peer draft", composer: "Peer composer" };
    const change = { operation: "draft", conversationId: CHAT, ...saved } as const;
    await typeDraft("First");
    await typeDraft("Later");
    await switchChats(async () => {
      expect(await peer.assistantHistoryWrite?.(change)).toMatchObject({ state: "saved" });
    });
    const composer = () => document.querySelector<HTMLTextAreaElement>('textarea[name="message"]')?.value;
    expect(composer()).toBe("Later");
    expect(writes.slice(start)).toMatchObject([
      { operation: "select", conversationId: OTHER }, change, { operation: "select", conversationId: CHAT },
    ]);
    await act(async () => hold.resolve());
    await view.settle();
    expect(document.querySelector("#hub-shell-assistant")?.textContent).toContain("Chat not saved");
    expect(composer()).toBe("Later");
    expect(writes.slice(start + 3)).toEqual([{ operation: "draft", conversationId: CHAT, draft: "First", composer: "First" }]);
    expect(await client.assistantConversation(CHAT)).toMatchObject(saved);
    await switchChats();
    expect(composer()).toBe("Later");
    expect(writes.slice(start + 4)).toMatchObject([{ operation: "select", conversationId: OTHER }, { operation: "select", conversationId: CHAT }]);
    expect(await client.assistantConversation(CHAT)).toMatchObject(saved);
  } finally {
    hold.resolve();
    await view.close();
  }
});

it("keeps newer local typing on return while a draft receipt is held", async () => {
  const hold = Promise.withResolvers<void>();
  const view = await shell(true, undefined, undefined, {
    draft: async (input, write) => {
      const receipt = await write();
      if (input.composer === "First") await hold.promise;
      return receipt;
    },
  });
  const { client, writes } = view.server;
  try {
    const first = { draft: "First", composer: "First" }, next = { draft: "Later", composer: "Later" };
    await typeDraft(first.composer);
    await typeDraft(next.composer);
    expect(await client.assistantConversation(CHAT)).toMatchObject(first);
    const start = writes.length;
    await switchChats();
    const field = document.querySelector<HTMLTextAreaElement>('#hub-panel-assistant textarea[name="message"]');
    assert.ok(field !== null);
    expect(field.value).toBe(next.composer);
    expect(writes.slice(start)).toMatchObject([{ operation: "select", conversationId: OTHER }, { operation: "select", conversationId: CHAT }]);
    await act(async () => hold.resolve());
    expect(writes.slice(start + 2)).toEqual([{ operation: "draft", conversationId: CHAT, previousDigest: assistantDraftDigest(CHAT, first), ...next }]);
    expect(await client.assistantConversation(CHAT)).toMatchObject(next);
    expect(field.value).toBe(next.composer);
  } finally {
    hold.resolve();
    await view.close();
  }
});

it.each(["Rename", "Delete"] as const)("opens %s on the first click after switching away and back", async action => {
  const view = await shell(true);
  const { client, repository, now, writes } = view.server;
  try {
    const before = await editEvidence(client, CHAT);
    await switchChats();
    const after = await editEvidence(client, CHAT);
    expect(after.expectedRevision).toBe(before.expectedRevision + 1);
    expect(after.expectedEditToken).not.toBe(before.expectedEditToken);
    await click(history);
    const start = writes.length;
    await click(`[aria-label="${action} chat Saved chat"]`);
    expect(writes.slice(start)).toEqual([]);
    assert.ok(document.querySelector(".hub-history [role=alert]") === null);
    await confirmEdit(action, "Saved chat", "Reviewed chat");
    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    expect(writes.slice(start)).toEqual([{ ...request, conversationId: CHAT, ...after }]);
    expect(repository.conversation(CHAT, now())?.title).toBe(action === "Rename" ? "Reviewed chat" : undefined);
  } finally { await view.close(); }
});

it.each(["loaded", "unopened"] as const)("opens Rename on the first click after displaying a peer title for a %s chat", async state => {
  const { commands, report } = historyFeed(), view = await shell(true, commands);
  const { client, writes } = view.server, peer = view.connect();
  try {
    if (state === "loaded") await switchChats();
    await click(history);
    const before = await editEvidence(client);
    expect(await peer.assistantHistoryWrite?.({ operation: "rename", conversationId: OTHER, title: "Peer title", ...before }))
      .toMatchObject({ state: "saved" });
    await act(async () => report(2));
    await view.settle();
    expect(document.querySelector(".hub-history")?.textContent).toContain("Peer title");
    const after = await editEvidence(client), start = writes.length;
    await click('[aria-label="Rename chat Peer title"]');
    expect(writes.slice(start)).toEqual([]);
    assert.ok(document.querySelector(".hub-history [role=alert]") === null);
    await confirmEdit("Rename", "Peer title", "Reviewed chat");
    expect(writes.slice(start)).toEqual([{ operation: "rename", conversationId: OTHER, title: "Reviewed chat", ...after }]);
    expect((await client.assistantConversation(OTHER)).title).toBe("Reviewed chat");
    expect(view.created()).toBe(CHAT);
  } finally { await view.close(); }
});

it.each(["draft", "queue"] as const)("requires fresh confirmation when a displayed peer title accompanies a changed %s", async changed => {
  const { commands, report } = historyFeed(), view = await shell(true, commands);
  const { client, repository, now, writes } = view.server, peer = view.connect();
  try {
    await switchChats();
    await click(history);
    const before = await editEvidence(client);
    expect(await peer.assistantHistoryWrite?.({ operation: "rename", conversationId: OTHER, title: "Peer title", ...before }))
      .toMatchObject({ state: "saved" });
    if (changed === "draft") {
      expect(await peer.assistantHistoryWrite?.({ operation: "draft", conversationId: OTHER, draft: "Peer draft", composer: "Peer draft" }))
        .toMatchObject({ state: "saved" });
    } else {
      seedWaiting(view.server, OTHER);
    }
    await act(async () => report(2));
    await view.settle();
    expect(document.querySelector(".hub-history")?.textContent).toContain("Peer title");
    const detail = await client.assistantConversation(OTHER), queue = repository.queueView(OTHER, now());
    const after = await editEvidence(client), start = writes.length;
    await click('[aria-label="Delete chat Peer title"]');
    assert.ok(document.querySelector('[role="dialog"]') === null);
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    expect(writes.slice(start)).toEqual([]);
    expect(await client.assistantConversation(OTHER)).toEqual(detail);
    expect(repository.queueView(OTHER, now())).toEqual(queue);
    await click('[aria-label="Delete chat Peer title"]');
    await confirmEdit("Delete", "Peer title", "");
    expect(writes.slice(start)).toEqual([{ operation: "clear", conversationId: OTHER, ...after }]);
    expect(repository.conversation(OTHER, now())).toBeUndefined();
  } finally { await view.close(); }
});

it.each(["draft", "queue", "title only"] as const)("checks a peer %s change after a local draft saves and History reloads", async changed => {
  let detailReads = 0;
  const view = await shell(true, undefined, undefined, {
    detail: async (id, response) => {
      if (id === OTHER) detailReads++;
      return response;
    },
  });
  const { client, repository, now, writes } = view.server, peer = view.connect();
  try {
    await click(history);
    await click(".hub-chat-open:not([aria-current])");
    const field = document.querySelector<HTMLTextAreaElement>('#hub-panel-assistant textarea[name="message"]');
    expect(field?.disabled).toBe(false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "Local saved draft");
      field?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(await client.assistantConversation(OTHER)).toMatchObject({ draft: "Local saved draft", composer: "Local saved draft" });
    await click(history);
    await click(".hub-chat-open:not([aria-current])");
    expect(view.created()).toBe(CHAT);
    const before = await editEvidence(client);
    expect(await peer.assistantHistoryWrite?.({ operation: "rename", conversationId: OTHER, title: "Peer title", ...before }))
      .toMatchObject({ state: "saved" });
    if (changed === "draft") {
      expect(await peer.assistantHistoryWrite?.({ operation: "draft", conversationId: OTHER, draft: "Peer draft", composer: "Peer draft",
        previousDigest: assistantDraftDigest(OTHER, { draft: "Local saved draft", composer: "Local saved draft" }) }))
        .toMatchObject({ state: "saved" });
    } else if (changed === "queue") {
      seedWaiting(view.server, OTHER);
    }
    const reads = detailReads;
    await click(history);
    await click('#hub-shell-assistant > header [aria-label="New chat"]');
    await view.settle();
    expect(detailReads).toBeGreaterThan(reads);
    expect(document.querySelector(".hub-chat-title")?.textContent).toBe("New chat");
    await click(history);
    const detail = await client.assistantConversation(OTHER), queue = repository.queueView(OTHER, now());
    const fresh = await editEvidence(client), start = writes.length;
    await click('[aria-label="Delete chat Peer title"]');
    expect(writes.slice(start)).toEqual([]);
    if (changed === "title only") {
      assert.ok(document.querySelector(".hub-history [role=alert]") === null);
    } else {
      assert.ok(document.querySelector('[role="dialog"]') === null);
      expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
      expect(await client.assistantConversation(OTHER)).toEqual(detail);
      expect(repository.queueView(OTHER, now())).toEqual(queue);
      await click('[aria-label="Delete chat Peer title"]');
    }
    await confirmEdit("Delete", "Peer title", "");
    expect(writes.slice(start)).toEqual([{ operation: "clear", conversationId: OTHER, ...fresh }]);
    expect(repository.conversation(OTHER, now())).toBeUndefined();
  } finally { await view.close(); }
});

it.each([
  ["Delete", "operation"], ["Delete", "conversation"], ["Rename", "revision"],
] as const)("reports an unknown outcome when the %s receipt mismatches the %s", async (action, mismatch) => {
  const view = await shell(true, undefined, undefined, {
    editReceipt: (request) => {
      if (mismatch === "conversation") return Response.json({ state: "cleared", conversationId: CHAT, transmissionMayHaveStarted: false });
      return Response.json({ state: "saved", conversationId: request.conversationId, revision: request.expectedRevision });
    },
  });
  const { client, repository, now, writes } = view.server;
  try {
    const fresh = await editEvidence(client), start = writes.length;
    await click(history);
    await click(`[aria-label="${action} chat Other chat"]`);
    await confirmEdit(action, "Other chat", "Reviewed chat");
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ERROR_CATALOG.ASSISTANT_OUTCOME_UNKNOWN.text);
    assert.ok(document.querySelector('[role="dialog"]') === null);
    expect(document.querySelector('#hub-shell-assistant + [role="status"]')?.textContent).toBe("");
    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    expect(writes.slice(start)).toEqual([{ ...request, conversationId: OTHER, ...fresh }]);
    expect(repository.conversation(OTHER, now())?.title).toBe(action === "Rename" ? "Reviewed chat" : undefined);
  } finally { await view.close(); }
});

it.each(["reselect", "late reply"] as const)("opens Rename on the first click after a local reply and %s", async scenario => {
  const release = Promise.withResolvers<void>();
  let held = false;
  const view = await shell(true, undefined, undefined, {
    answerSend: true,
    detail: async (id, response) => {
      if (scenario === "late reply" && id === CHAT && !held && (await response.clone().text()).includes("Ready to help.")) {
        held = true;
        await release.promise;
      }
      return response;
    },
  });
  const { client, writes } = view.server;
  try {
    await typeDraft("What can I do here?");
    await click('[aria-label="Send message"]');
    if (scenario === "reselect") {
      expect(document.querySelector('[role="log"]')?.textContent).toContain("Ready to help.");
      await switchChats();
    } else {
      expect(held).toBe(true);
      await typeDraft("Next question");
      await typeDraft("Edited next question");
      await act(async () => release.resolve());
      await view.settle();
      expect((await client.assistantConversation(CHAT)).composer).toBe("Edited next question");
    }
    expect(document.querySelector('[role="log"]')?.textContent).toContain("Ready to help.");
    const evidence = await editEvidence(client, CHAT), start = writes.length;
    await click("#hub-panel-assistant .hub-chat-title");
    assert.ok(document.querySelector('[role="dialog"]') !== null);
    await confirmEdit("Rename", "Saved chat", "Reviewed chat");
    expect(writes.slice(start)).toEqual([{ operation: "rename", conversationId: CHAT, title: "Reviewed chat", ...evidence }]);
  } finally {
    release.resolve();
    await view.close();
  }
});

it("checks both fields before saving new typing directly after a lost response", async () => {
  const view = await shell(true, undefined, undefined, {
    draft: async (input, write) => {
      const reply = await write();
      if (input.composer === "Earlier") throw Error("Lost response");
      return reply;
    },
  });
  const { client, writes } = view.server;
  try {
    await typeDraft("Earlier");
    expect(document.querySelector("#hub-panel-assistant")?.textContent).toContain("Chat not saved");
    const start = writes.length;
    await typeDraft("New typing");
    expect(writes.slice(start)).toEqual([{ operation: "draft", conversationId: CHAT,
      previousDigest: assistantDraftDigest(CHAT, { draft: "Earlier", composer: "Earlier" }), draft: "New typing", composer: "New typing" }]);
    expect(await client.assistantConversation(CHAT)).toMatchObject({ draft: "New typing", composer: "New typing" });
    await click(history);
    await click('[aria-label="Delete chat Saved chat"]');
    assert.ok(document.querySelector('[role="dialog"]') !== null);
    expect(writes.slice(start + 1)).toEqual([]);
  } finally { await view.close(); }
});
