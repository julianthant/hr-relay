// @vitest-environment jsdom
import { act } from "react";
import { expect, it } from "vitest";
import { ASSISTANT_FAILURES } from "../../../../src/models/dashboard/assistant.js";
import { CHAT, OTHER, click, confirmEdit, editEvidence, historyFeed, seedWaiting, setupHistoryShell, shell } from "../../../support/helpers/dashboard/assistant-history-shell.js";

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
    expect(document.querySelector(".hub-history [role=alert]")).toBeNull();
    await confirmEdit(action, title, "Reviewed chat");
    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    expect(writes.slice(start)).toEqual([{ ...request, conversationId: OTHER, ...selected }]);
  } finally { await view.close(); }
});

async function switchChats(): Promise<void> {
  await click(history);
  await click(".hub-chat-open:not([aria-current])");
  expect(document.querySelector(".hub-chat-title")?.textContent).toBe("Other chat");
  await click(history);
  await click(".hub-chat-open:not([aria-current])");
  expect(document.querySelector(".hub-chat-title")?.textContent).toBe("Saved chat");
}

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
    expect(document.querySelector(".hub-history [role=alert]")).toBeNull();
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
    expect(document.querySelector(".hub-history [role=alert]")).toBeNull();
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
    expect(document.querySelector('[role="dialog"]')).toBeNull();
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
