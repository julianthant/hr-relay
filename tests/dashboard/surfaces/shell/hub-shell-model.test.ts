// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { chatAge, createLocalHubChatsPort, useHubChats, type HubChat, type HubChatsPort } from "../../../../src/dashboard/surfaces/shell/hub-shell-model.js";

it("chat operations retain exact identities and reject unavailable or blank renames", async () => {
  const port = createLocalHubChatsPort();
  const first = port.read()[0];
  await port.rename(first.id, "  Reviewed record  ");
  assert.equal(port.read()[0]?.title, "Reviewed record");
  await assert.rejects(port.rename(first.id, " "), /HUB_CHAT_TITLE_INVALID/);
  await assert.rejects(port.rename("missing", "Title"), /HUB_CHAT_UNAVAILABLE/);
  await port.remove(first.id);
  assert.equal(port.read().some(chat => chat.id === first.id), false);
  await assert.rejects(port.remove(first.id), /HUB_CHAT_UNAVAILABLE/);
  const created = await port.create();
  assert.equal(created.title, "New chat");
  assert.equal(port.read()[0]?.id, created.id);
  assert.notEqual((await port.create()).id, created.id);
  for (const chat of port.read()) await port.remove(chat.id);
  assert.deepEqual(port.read(), []);
});
it("chat ages use the approved minute wording and day boundaries", () => {
  assert.deepEqual([0, 1, 2, 60, 1440, 4320].map(chatAge), ["Just now", "1 minute ago", "2 minutes ago", "1 hr ago", "1 day ago", "3 days ago"]);
});

it("the chat list follows its port and moves off a chat that was deleted elsewhere", async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const chat = (id: string): HubChat => ({ id, title: id, minutes: 0, group: "Today" });
  const listeners = new Set<() => void>();
  let chats = [chat("own"), chat("other")];
  const port: HubChatsPort = {
    ...createLocalHubChatsPort(), read: () => chats, version: () => chats, selectedId: () => chats[0]?.id,
    subscribe: listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  const shown: Pick<ReturnType<typeof useHubChats>, "chats" | "currentId">[] = [];
  function List() {
    shown.push(useHubChats(port));
    return null;
  }
  const publish = (next: HubChat[]) => act(async () => {
    chats = next;
    for (const listener of listeners) listener();
  });
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(List)));
    assert.equal(shown.at(-1)?.currentId, "own");
    await publish([chat("new"), chat("own"), chat("other")]);
    assert.deepEqual(shown.at(-1)?.chats.map(({ id }) => id), ["new", "own", "other"]);
    assert.equal(shown.at(-1)?.currentId, "own");
    await publish([chat("new"), chat("other")]);
    assert.equal(shown.at(-1)?.currentId, "new");
  } finally { await act(async () => root.unmount()); }
});
