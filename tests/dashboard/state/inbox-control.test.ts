// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it } from "vitest";
import { CommandResultSchema, NotificationCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { CommandIdSchema } from "../../../src/rules/identity/ids.js";
import { commandId, commandRow, firstItem, harness, id, now, openItem, publication, row, tick, unmountInboxHarness } from "../../support/helpers/dashboard/inbox-wiring-harness.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(unmountInboxHarness);

it("marks a served command notice read once its result has opened", async () => {
  const h = await harness();
  h.setRows([commandRow("command-refused")]);
  const refused = CommandIdSchema.parse(commandId);
  const request = NotificationCommandRequestSchema.parse({ commandId: refused, requestedAt: now, requestedBy: "local-operator", source: "dashboard", family: "notification",
    type: "notification-read", target: { notificationId: id, actorId: "local-operator", expectedVersion: 1 } });
  const result = CommandResultSchema.parse({ state: "rejected", commandId: refused, code: "policy-refused", message: "Relay did not do this, so nothing changed." });
  const { signal } = new AbortController();
  const client = { ...h.client, notificationTarget: async (_id: string, active?: AbortSignal) => {
    assert.equal(active, signal);
    return { kind: "command-result" as const, commandId: refused, day: "2026-08-03", request, result };
  } };
  const scope = { ...h.binding.scope, client };
  await h.render(true, { ...h.binding, scope }, client);
  assert.equal(firstItem(h.value).read, false);
  const steps: string[] = [];
  await act(async () => {
    h.value.open(firstItem(h.value), { signal, current: () => true, ignored: () => steps.push("ignored"), refused: () => steps.push("refused"),
      opened: () => steps.push("opened"), navigate: (target, opened) => {
        steps.push(target.kind);
        opened();
      } });
    await tick();
    await tick();
  });
  assert.deepEqual(steps, ["command-result", "opened"]);
  assert.deepEqual(h.commands.map(command => command.type), ["notification-read"]);
  assert.equal(firstItem(h.value).read, true);
});

it("leaves a notice that arrived after the list was drawn unread when Mark all read is pressed", async () => {
  const h = await harness();
  const shown = h.value, late = "00000000-0000-4000-8000-000000000119";
  h.setRows([row(), row("verified-done", { notificationId: late })]);
  await act(async () => shown.readAll());
  assert.deepEqual(h.commands.map(command => "members" in command.target ? command.target.members : []), [[{ notificationId: id, expectedVersion: 1 }]]);
  await h.render();
  assert(h.value.state.state === "ready");
  assert.deepEqual(new Map(h.value.state.items.map(item => [item.id, item.read])), new Map([[id, true], [late, false]]));
});

it("leaves a repeat that arrived after the list was drawn unread when its folded notice is opened", async () => {
  const h = await harness();
  const shown = h.value, item = firstItem(shown), repeat = row("storage-degraded", { notificationId: "00000000-0000-4000-8000-000000000118" });
  h.setRows([row(), repeat]);
  await act(async () => {
    h.listeners[0](publication(repeat));
    await tick();
  });
  assert.deepEqual(await openItem(shown, item), ["opened"]);
  assert.deepEqual(h.commands.map(command => "notificationId" in command.target ? command.target.notificationId : ""), [id]);
  assert.equal(firstItem(h.value).read, false);
});

it("keeps the rows for one failed read, then shows only the message until a read works", async () => {
  const h = await harness();
  await h.failList();
  assert.equal(firstItem(h.value).id, id);
  assert.equal(h.value.canAct(id), false);
  await h.failList();
  assert.equal(h.value.state.state, "unavailable");
  assert.equal(h.value.notice, "", "the panel's own message is the only one");
  h.setRows([row("verified-done")]);
  await h.render();
  assert.equal(firstItem(h.value).title, "Run completed");
  assert.equal(h.value.canAct(id), true);
});
