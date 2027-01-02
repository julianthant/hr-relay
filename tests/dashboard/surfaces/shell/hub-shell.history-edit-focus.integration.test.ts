// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { AssistantLauncher } from "../../../../src/dashboard/surfaces/shell/assistant-launcher.js";
import { ASSISTANT_FAILURES } from "../../../../src/models/dashboard/assistant.js";
import { CHAT, OTHER, click, confirmEdit, editEvidence, historyFeed, setupHistoryShell, shell } from "../../../support/helpers/dashboard/assistant-history-shell.js";

setupHistoryShell();

async function openEdit(action: "Rename" | "Delete", title: string): Promise<HTMLButtonElement> {
  const selector = `[aria-label="${action} chat ${title}"]`;
  const trigger = document.querySelector<HTMLButtonElement>(selector);
  assert.ok(trigger);
  await act(async () => trigger.focus());
  assert.ok(document.activeElement === trigger);
  await click(selector);
  assert.ok(document.querySelector('[role="dialog"]') !== null);
  return trigger;
}

it.each([
  ["Rename", "the History heading", "before the list refreshes"],
  ["Delete", "the History heading", "before the list refreshes"],
  ["Rename", "the History heading", "after the list refreshes"],
  ["Delete", "the History heading", "after the list refreshes"],
  ["Rename", "the surviving chat", "before the list refreshes"],
  ["Delete", "the surviving chat", "before the list refreshes"],
] as const)("returns focus from a refused %s to %s when a peer deleted the chat and the operator confirms %s", async (action, destination, timing) => {
  const { commands, report } = historyFeed(), view = await shell(true, commands);
  const { client, repository, now, writes } = view.server, peer = view.connect();
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const survives = destination === "the surviving chat";
  try {
    await act(async () => root.render(createElement(TooltipProvider, null, createElement(AssistantLauncher))));
    assert.ok(host.querySelector("[data-assistant-launcher]") !== null);
    await click('#hub-panel-assistant [aria-label="History"]');
    const heading = document.querySelector<HTMLElement>(".hub-slot-title");
    assert.ok(heading);
    expect(heading.textContent).toBe("History");
    if (!survives) {
      await openEdit("Delete", "Other chat");
      await confirmEdit("Delete", "Other chat", "");
      expect(repository.conversation(OTHER, now())).toBeUndefined();
    }
    const announced = survives ? "" : "Chat deleted.";
    const status = () => document.querySelector('#hub-shell-assistant + [role="status"]')?.textContent;
    expect(status()).toBe(announced);

    const trigger = await openEdit(action, "Saved chat");
    const reviewed = await editEvidence(client, CHAT);
    expect(await peer.assistantHistoryWrite?.({ operation: "clear", conversationId: CHAT, ...reviewed })).toMatchObject({ state: "cleared" });
    const remaining = (await client.assistantHistory()).chats;
    expect(remaining.map(chat => chat.id)).toEqual(survives ? [OTHER] : []);
    if (timing === "after the list refreshes") {
      await act(async () => report(2));
      await view.settle();
      expect(document.querySelector(".hub-history")?.textContent).toContain("No chats yet");
    }
    expect(trigger.isConnected).toBe(timing === "before the list refreshes");

    const start = writes.length;
    await confirmEdit(action, "Saved chat", "Reviewed chat");
    await view.settle();
    assert.ok(document.querySelector('[role="dialog"]') === null);
    expect(trigger.isConnected).toBe(false);
    expect(document.querySelector<HTMLElement>("#hub-shell-assistant")?.hidden).toBe(false);
    expect(heading.isConnected).toBe(true);
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    expect(document.querySelector(".hub-history")?.textContent).toContain(survives ? "Other chat" : "No chats yet");
    expect(status()).toBe(announced);

    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    expect(writes.slice(start)).toEqual([{ ...request, conversationId: CHAT, ...reviewed }]);
    expect((await client.assistantHistory()).chats).toEqual(remaining);
    expect(repository.conversation(CHAT, now())).toBeUndefined();

    const target = survives ? document.querySelector<HTMLElement>(".hub-chat-open") : heading;
    assert.ok(target);
    assert.ok(document.activeElement === target, `focus returns to ${destination}`);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    await view.close();
  }
});
