// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it } from "vitest";
import { foldRows, inboxProjection, notificationPolicy, notificationTargetMatches } from "../../../src/dashboard/state/inbox-wiring-adapter.js";
import { alertSwitch } from "../../../src/dashboard/surfaces/notifications/notification-rail-model.js";
import { NEUTRAL_PERSON_PREFERENCES } from "../../../src/models/config/person-preferences.js";
import { NotificationWireSchema } from "../../../src/models/dashboard/notification-wire.js";
import { NotificationTargetSchema } from "../../../src/models/notifications/notification-target.js";
import { CommandIdSchema } from "../../../src/rules/identity/ids.js";
import { NotificationCommandRequestSchema, CommandResultSchema } from "../../../src/rules/commands/commands.js";
import { verifyShellCommandEffect } from "../../../src/dashboard/app/commands/command-dispatch.js";
import { commandId, commandRow, ERROR, firstItem, harness, id, now, openItem, publication, row, runId, shownIds, tick,
  unmountInboxHarness } from "../../support/helpers/dashboard/inbox-wiring-harness.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(unmountInboxHarness);
it("adds a published row and raises its arrival with no inbox request", async () => {
  const h = await harness();
  const completed = row("verified-done", { notificationId: "00000000-0000-4000-8000-000000000119" });
  const arrivals: string[] = [];
  h.value.onPublication(arrival => arrivals.push(arrival.item.id));
  await act(async () => { h.listeners[0](publication(completed)); await tick(); });
  assert.deepEqual(h.requests, [], "the row, the status and the target all come from the stream");
  assert.deepEqual(arrivals, [completed.notificationId]);
  assert(h.value.state.state === "ready");
  assert.deepEqual(h.value.state.items.map(item => item.id).sort(), [id, completed.notificationId].sort());
  assert.equal(h.value.notice, "");
  await act(async () => { h.listeners[0](publication(completed)); await tick(); });
  assert.deepEqual(arrivals, [completed.notificationId], "a source seen twice is admitted once");
});

it("replaces a held row by a listed row at or above its revision and keeps a newer held row", async () => {
  const h = await harness();
  const newer = row("storage-degraded", { revision: 3, readState: "read", state: "read" });
  await act(async () => { h.listeners[0](publication(newer, 1)); await tick(); });
  assert.equal(firstItem(h.value).read, true);
  await act(async () => { h.listeners[0](publication(row("storage-degraded", { revision: 2 }), 2)); await tick(); });
  assert.equal(firstItem(h.value).read, true, "an older listed row does not replace the held one");
});

it("keeps a storage group as one row with its count when a member is published", async () => {
  const a = "00000000-0000-4000-8000-0000000000d1", b = "00000000-0000-4000-8000-0000000000d2", c = "00000000-0000-4000-8000-0000000000d3";
  const storage = { context: { state: "storage", concern: "backup" } };
  const group = (members: readonly (readonly [string, number])[], count: number) => row("storage-degraded", { ...storage, notificationId: members[0][0], revision: members[0][1], count,
    group: { concern: "backup", members: members.map(([notificationId, revision]) => ({ notificationId, revision })) } });
  const h = await harness();
  h.setRows([group([[a, 1], [b, 1]], 2)]);
  await h.render();
  const member = row("storage-degraded", { ...storage, notificationId: c, revision: 1 });
  await act(async () => { h.listeners[0](publication(member, 1, group([[c, 1], [a, 1], [b, 1]], 3))); await tick(); });
  assert(h.value.state.state === "ready");
  assert.deepEqual(h.value.state.items.map(item => [item.id, item.count]), [[c, 3]]);
  const folded = row("storage-degraded", { ...storage, notificationId: a, revision: 2, count: 2 });
  await act(async () => { h.listeners[0](publication(folded, 2, group([[c, 1], [a, 2], [b, 1]], 4))); await tick(); });
  assert(h.value.state.state === "ready");
  assert.deepEqual(h.value.state.items.map(item => [item.id, item.count]), [[c, 4]], "a member's fold replaces the group, never adds a row beside it");
  assert.deepEqual(h.requests, []);
});

it("takes a replacement snapshot whose storage group holds more members than a held publication's group", async () => {
  const a = "00000000-0000-4000-8000-0000000000d1", b = "00000000-0000-4000-8000-0000000000d2", c = "00000000-0000-4000-8000-0000000000d3";
  const storage = { context: { state: "storage", concern: "backup" } };
  const group = (members: readonly (readonly [string, number])[], count: number) => row("storage-degraded", { ...storage, notificationId: members[0][0], revision: members[0][1], count,
    group: { concern: "backup", members: members.map(([notificationId, revision]) => ({ notificationId, revision })) } });
  const h = await harness();
  h.setRows([row("storage-degraded", { ...storage, notificationId: a, revision: 1 })]);
  await h.render();
  await act(async () => { h.listeners[0](publication(row("storage-degraded", { ...storage, notificationId: b, revision: 1 }), 1, group([[b, 1], [a, 1]], 2))); await tick(); });
  assert(h.value.state.state === "ready");
  assert.deepEqual(h.value.state.items.map(item => [item.id, item.count]), [[b, 2]]);

  h.setRows([group([[c, 1], [b, 1], [a, 1]], 3)]);
  await h.render();
  assert(h.value.state.state === "ready");
  assert.deepEqual(h.value.state.items.map(item => [item.id, item.count]), [[c, 3]], "the snapshot's group stands; the held publication never shrinks it");
  assert.deepEqual(h.requests, []);
});

it("keeps a confirmed readback over a later day snapshot frozen before the command, and yields once the day catches up", async () => {
  const h = await harness();
  const before = h.value.state.state === "ready" ? h.value.state.items : [];
  assert.deepEqual(await openItem(h.value), ["opened"]);
  assert.equal(firstItem(h.value).read, true);
  h.serveDay([row()]);
  await h.render();
  assert.equal(firstItem(h.value).read, true, "a snapshot behind the readback does not undo the confirmed read");
  h.serveDay([row("storage-degraded", { revision: 3, readState: "unread", state: "unread" })]);
  await h.render();
  assert.equal(firstItem(h.value).read, false, "a snapshot ahead of the readback replaces it");
  assert.equal(before.length, 1);
});

for (const replacement of ["actor", "client", "authority"] as const) it(`does not reconcile an old command into a replacement ${replacement}`, async () => {
  const h = await harness(), release = h.holdCommands();
  assert.deepEqual(await openItem(h.value), ["opened"]);
  assert.equal(h.commands.length, 1);
  const client = replacement === "client" ? { ...h.client } : h.client;
  const scope = { ...h.binding.scope, dayRequest: {}, client, ...(replacement === "actor" ? { actorId: "replacement-operator" } : {}), ...(replacement === "authority" ? { authority: {} } : {}) };
  await h.render(true, { ...h.binding, scope }, client);
  await act(async () => {
    release();
    for (let turn = 0; turn < 10; turn += 1) await tick();
  });
  assert.deepEqual(h.requests, [`/api/v1/notifications/${id}/target`, "/api/v1/commands"]);
  assert.equal(h.refreshes, 0);
  assert.equal(h.commands.length, 1);
});

it("retains a lost collection response and blocks overlapping single-row or collection retries", async () => {
  const h = await harness(); h.lose();
  await act(async () => h.value.readAll());
  const retained = h.binding.executor.retainedAttempts()[0]; assert.equal(retained.outcome?.kind, "uncertain");
  await act(async () => h.value.readAll());
  assert.deepEqual(await openItem(h.value), ["opened"]);
  assert.equal(firstItem(h.value).read, false);
  assert.equal(h.commands.length, 1);
  assert.equal(h.binding.executor.retainedAttempts()[0].request.commandId, retained.request.commandId);
});
it("does not start read-all while an overlapping single-row response is unknown", async () => {
  const h = await harness(); h.lose();
  assert.deepEqual(await openItem(h.value), ["opened"]);
  await act(async () => h.value.readAll());
  assert.equal(h.commands.length, 1); assert.equal(h.commands[0].type, "notification-read");
});

it("requires exact collection readback membership and one version advance for every reported effect", async () => {
  const h = await harness();
  const request = NotificationCommandRequestSchema.parse({ commandId: crypto.randomUUID(), requestedAt: now, requestedBy: "local-operator", source: "dashboard", family: "notification", type: "notification-read-all",
    target: { actorId: "local-operator", members: [{ notificationId: id, expectedVersion: 1 }], matchingCount: 1 } });
  const reply = { state: "applied", commandId: request.commandId };
  const response = (notificationId: string, revision: number) => CommandResultSchema.parse({ ...reply,
    affectedTargets: [{ family: "notification", notificationId }],
    notificationReceipt: { actorId: "local-operator", changes: [{ notificationId, revision }] } });
  for (const result of [response(runId, 2), response(id, 1), response(id, 3)]) {
    assert.equal((await verifyShellCommandEffect(h.client, "2026-08-03", request, result)).state, "mismatch");
  }
  assert.equal((await verifyShellCommandEffect(h.client, "2026-08-03", request, response(id, 2))).state, "matched");
  assert.equal(CommandResultSchema.safeParse({ ...reply, affectedTargets: [] }).success, false);
  const empty = CommandResultSchema.parse({ ...reply, affectedTargets: [], noChange: "no-matching-notifications",
    notificationReceipt: { actorId: "local-operator", changes: [] } });
  assert.equal((await verifyShellCommandEffect(h.client, "2026-08-03", request, empty)).state, "mismatch");
  assert.deepEqual(h.requests, []);
});

it("maps command notices with policy tone, served detail and priority, and counts unread danger and warning as needs you", () => {
  const conflict = "This changed before Relay got to it, so nothing was done. Check it and try again.";
  const unknown = commandRow("command-unknown", { summary: "Relay could not confirm whether this finished. Open it to check before trying again." });
  const refused = commandRow("command-refused", { notificationId: "00000000-0000-4000-8000-000000000112", readState: "read", state: "read", priority: false, summary: conflict });
  const bulk = commandRow("bulk-incomplete", { notificationId: "00000000-0000-4000-8000-000000000113", summary: "Some items in this batch were not done. Open it to see each one." });
  const positive = row("verified-done", { notificationId: "00000000-0000-4000-8000-000000000114" });
  const readDanger = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000115", readState: "read", state: "read" });
  const info = row("storage-degraded", { notificationId: "00000000-0000-4000-8000-000000000116", severity: "info", sourceEvent: { state: "unavailable" } });
  const warning = row("gate-opened", { notificationId: "00000000-0000-4000-8000-000000000117" });
  const projection = inboxProjection(foldRows([unknown, refused, bulk, positive, readDanger, info, warning]), now);
  assert.equal(projection.state.state, "ready");
  if (projection.state.state !== "ready") throw new Error("inbox unavailable");
  const [unknownItem, refusedItem, bulkItem, positiveItem] = projection.state.items;
  assert.equal(unknownItem.tone, "danger");
  assert.equal(unknownItem.priority, true);
  assert.equal(unknownItem.detail, "Relay could not confirm whether this finished. Open it to check before trying again.");
  assert.equal(unknownItem.action, "Open");
  assert.equal(unknownItem.read, false);
  assert.deepEqual(unknownItem.destination, { kind: "refused", reason: "target-unavailable" });
  assert.equal(refusedItem.tone, "warning");
  assert.equal(refusedItem.priority, false);
  assert.equal(refusedItem.detail, conflict);
  assert.equal(refusedItem.read, true);
  assert.equal(bulkItem.tone, "warning");
  assert.equal(bulkItem.priority, true);
  assert.equal(bulkItem.detail, "Some items in this batch were not done. Open it to see each one.");
  assert.equal(bulkItem.action, "Open");
  assert.equal(positiveItem.priority, false);
  assert.equal(projection.state.items.filter(item => item.priority && !item.read).length, 3);
  const fallback = inboxProjection(foldRows([
    commandRow("command-refused", { sourceEvent: { state: "unavailable" }, severity: "error", summary: "Served summary." }),
    commandRow("command-unknown", { notificationId: "00000000-0000-4000-8000-000000000118", sourceEvent: { state: "unavailable" }, severity: "warning", summary: "Served summary." }),
  ]), now);
  if (fallback.state.state !== "ready") throw new Error("inbox unavailable");
  assert.equal(fallback.state.items[0].tone, "danger");
  assert.equal(fallback.state.items[1].tone, "warning");
  assert.equal(fallback.state.items[0].detail, "Served summary.");
  assert.equal(notificationPolicy(commandRow("command-refused"))?.detail, "Relay did not do this, so nothing changed.");
  assert.equal(notificationPolicy(commandRow("command-unknown"))?.tone, "danger");
  assert.equal(notificationPolicy(commandRow("bulk-incomplete"))?.tone, "warning");
});

it("matches recovery and command-result targets by command id and bulk results by bulk command id", () => {
  const parsed = CommandIdSchema.parse(commandId);
  const other = CommandIdSchema.parse("00000000-0000-4000-8000-000000000555");
  const request = NotificationCommandRequestSchema.parse({ commandId: parsed, requestedAt: now, requestedBy: "local-operator", source: "dashboard", family: "notification", type: "notification-read", target: { notificationId: id, actorId: "local-operator", expectedVersion: 1 } });
  const result = CommandResultSchema.parse({ state: "rejected", commandId: parsed, code: "policy-refused", message: "Relay did not do this, so nothing changed." });
  const recovery = { kind: "recovery" as const, commandId: parsed, request };
  const commandResult = { kind: "command-result" as const, commandId: parsed, day: "2026-08-03", request, result };
  const bulk = (bulkCommandId: typeof parsed) => NotificationTargetSchema.parse({ kind: "bulk-result", bulkCommandId, type: "retry", requestedCount: 1, results: [], notAttempted: [], days: {} });
  assert.equal(notificationTargetMatches(commandRow("command-unknown"), recovery), true);
  assert.equal(notificationTargetMatches(commandRow("command-unknown"), { ...recovery, commandId: other }), false);
  assert.equal(notificationTargetMatches(commandRow("command-refused"), commandResult), true);
  assert.equal(notificationTargetMatches(commandRow("command-refused"), { ...commandResult, commandId: other }), false);
  assert.equal(notificationTargetMatches(commandRow("bulk-incomplete"), bulk(parsed)), true);
  assert.equal(notificationTargetMatches(commandRow("bulk-incomplete"), bulk(other)), false);
  assert.equal(notificationTargetMatches(commandRow("command-refused"), recovery), false);
  assert.equal(notificationTargetMatches(commandRow("command-unknown"), commandResult), true);
  assert.equal(notificationTargetMatches(commandRow("bulk-incomplete"), recovery), false);
  assert.equal(notificationTargetMatches(row(), recovery), false);
  assert.equal(notificationTargetMatches(commandRow("command-unknown"), { kind: "storage" }), false);
});

it("clears an item's whole group at once and keeps it gone while a stale day still lists it", async () => {
  const h = await harness();
  const first = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000501", occurredAt: "2026-08-03T16:59:00.000Z", summary: "CRM sign-in failed." });
  const repeat = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000502", occurredAt: "2026-08-03T16:58:00.000Z", summary: "CRM sign-in failed." });
  const other = row("verified-done", { notificationId: "00000000-0000-4000-8000-000000000503" });
  h.setRows([first, repeat, other]); await h.render();
  assert.deepEqual(shownIds(h.value).sort(), [first.notificationId, other.notificationId], "the repeat folds into one item");
  let cleared: Promise<boolean> | undefined;
  await act(async () => { cleared = h.value.clear(first.notificationId); });
  await act(async () => { assert.equal(await cleared, true); });
  assert.deepEqual(h.commands.map(command => [command.type, "members" in command.target ? command.target.members.map(member => member.notificationId) : []]),
    [["notification-clear", [first.notificationId, repeat.notificationId]]], "one command names every member");
  h.serveDay([first, repeat, other]); await h.render();
  assert.deepEqual(shownIds(h.value), [other.notificationId], "a day snapshot frozen before the clear does not bring it back");
});

it("puts a refused clear back with one failure toast", async () => {
  const h = await harness();
  const failed = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000511" });
  h.setRows([failed]); await h.render();
  h.refuseClear();
  const release = h.holdCommands();
  let cleared: Promise<boolean> | undefined;
  await act(async () => { cleared = h.value.clear(failed.notificationId); });
  assert.deepEqual(shownIds(h.value), [], "the row leaves at once");
  release();
  await act(async () => { assert.equal(await cleared, false); });
  assert.deepEqual(shownIds(h.value), [failed.notificationId], "a refused clear puts it back");
  assert.deepEqual(h.feedbacks, ["refused"], "one toast");
});

it("clears a standing notice on its own while Clear all leaves another listed", async () => {
  const h = await harness();
  const waiting = row("gate-opened", { notificationId: "00000000-0000-4000-8000-000000000521", standing: true });
  const done = row("verified-done", { notificationId: "00000000-0000-4000-8000-000000000522" });
  const parked = row("write-parked", { notificationId: "00000000-0000-4000-8000-000000000523", standing: true });
  h.setRows([waiting, done, parked]); await h.render();
  assert.equal(h.value.state.state === "ready" && h.value.state.items.find(item => item.id === waiting.notificationId)?.standing, true);
  await act(async () => { await h.value.clearAll("all"); });
  assert.deepEqual([...shownIds(h.value)].sort(), [waiting.notificationId, parked.notificationId].sort());
  await act(async () => { assert.equal(await h.value.clear(parked.notificationId), true); });
  assert.deepEqual(h.commands.map(command => "members" in command.target ? command.target.members.map(member => member.notificationId) : []), [[done.notificationId], [parked.notificationId]]);
  assert.deepEqual(shownIds(h.value), [waiting.notificationId]);
});

it("Clear all skips a whole group with a standing row and clears a mixed-read group whole from Unread", async () => {
  const h = await harness();
  const unread = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000531", occurredAt: "2026-08-03T16:59:00.000Z", summary: "CRM sign-in failed." });
  const read = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000532", occurredAt: "2026-08-03T16:58:00.000Z", summary: "CRM sign-in failed.", readState: "read", state: "read" });
  const waiting = row("gate-opened", { notificationId: "00000000-0000-4000-8000-000000000533", occurredAt: "2026-08-03T16:57:00.000Z", standing: true });
  const waitingRepeat = row("gate-opened", { notificationId: "00000000-0000-4000-8000-000000000534", occurredAt: "2026-08-03T16:56:00.000Z" });
  h.setRows([unread, read, waiting, waitingRepeat]); await h.render();
  assert.equal(shownIds(h.value).length, 2, "each repeat folds into its item");
  await act(async () => { await h.value.clearAll("unread"); });
  assert.deepEqual(h.commands.map(command => "members" in command.target ? command.target.members.map(member => member.notificationId) : []),
    [[unread.notificationId, read.notificationId]], "one command; the standing group is left whole");
  assert.deepEqual(shownIds(h.value), [waiting.notificationId]);
});

it("Clear all names only the rows it showed, so a notice that arrives meanwhile stays", async () => {
  const h = await harness();
  const shown = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000541" });
  const arrived = row("verified-done", { notificationId: "00000000-0000-4000-8000-000000000542" });
  h.setRows([shown]); await h.render();
  h.setRows([shown, arrived]);
  await act(async () => { await h.value.clearAll("all"); });
  assert.deepEqual(h.commands.map(command => "members" in command.target ? command.target.members.map(member => member.notificationId) : []), [[shown.notificationId]]);
  await h.render();
  assert.deepEqual(shownIds(h.value), [arrived.notificationId]);
});

it("Unread Clear all judges an item by the rows it shows, not by a cleared row a stale day still lists", async () => {
  const h = await harness();
  const unread = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000551", occurredAt: "2026-08-03T16:58:00.000Z", summary: "CRM sign-in failed." });
  const read = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000552", occurredAt: "2026-08-03T16:59:00.000Z", summary: "CRM sign-in failed.", readState: "read", state: "read" });
  h.setRows([unread]); await h.render();
  await act(async () => { assert.equal(await h.value.clear(unread.notificationId), true); });
  h.setRows([read]); h.serveDay([unread, read]); await h.render();
  assert.deepEqual(shownIds(h.value), [read.notificationId]);
  await act(async () => { await h.value.clearAll("unread"); });
  assert.equal(h.commands.length, 1, "the read repeat is not unread, so nothing more is sent");
  await act(async () => { assert.equal(await h.value.clear(read.notificationId), true); });
  assert.deepEqual(h.commands.map(command => "members" in command.target ? command.target.members.map(member => member.notificationId) : []),
    [[unread.notificationId], [read.notificationId]], "clearing the item names only the row it shows");
});

it("confirms a clear whose row a repeat brought back, and a later Clear all is not blocked", async () => {
  const h = await harness();
  const failed = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000561" });
  h.setRows([failed]); await h.render();
  h.repeatClears();
  await act(async () => { assert.equal(await h.value.clear(failed.notificationId), true); });
  assert.deepEqual(h.feedbacks, []);
  h.setRows([NotificationWireSchema.parse({ ...failed, revision: 3 })]); await h.render();
  assert.deepEqual(shownIds(h.value), [failed.notificationId], "the repeat lists again as news");
  await act(async () => { await h.value.clearAll("all"); });
  assert.deepEqual(h.commands.map(command => "members" in command.target ? command.target.members.map(member => Number(member.expectedVersion)) : []), [[1], [3]]);
});

it("clears only the rows and revisions on screen when a publication arrives before the next render", async () => {
  const h = await harness();
  const shown = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000571", occurredAt: "2026-08-03T16:58:00.000Z", summary: "CRM sign-in failed." });
  const repeat = row("run-failed", { notificationId: "00000000-0000-4000-8000-000000000572", occurredAt: "2026-08-03T16:59:00.000Z", summary: "CRM sign-in failed." });
  const other = row("verified-done", { notificationId: "00000000-0000-4000-8000-000000000573" });
  const sent = () => h.commands.map(command => "members" in command.target ? command.target.members.map(member => [member.notificationId, Number(member.expectedVersion)]) : []);
  h.setRows([shown]); await h.render();
  const rendered = h.value;
  let cleared: Promise<boolean> | undefined;
  await act(async () => {
    for (const listener of h.listeners) { listener(publication(repeat, 1)); listener(publication(other, 2)); }
    cleared = rendered.clear(shown.notificationId);
    await cleared;
  });
  assert.equal(await cleared, true);
  assert.deepEqual(sent(), [[[shown.notificationId, 1]]], "a repeat published since joins no clear of the row on screen");
  assert.deepEqual(shownIds(h.value).sort(), [repeat.notificationId, other.notificationId]);

  h.setRows([repeat, other]); await h.render();
  const listed = h.value, late = row("verified-done", { notificationId: "00000000-0000-4000-8000-000000000574" });
  await act(async () => {
    for (const listener of h.listeners) listener(publication(late, 3));
    await listed.clearAll("all");
  });
  assert.deepEqual(sent()[1], [[repeat.notificationId, 1], [other.notificationId, 1]], "Clear all leaves the notice it never showed");
  assert.ok(shownIds(h.value).includes(late.notificationId));
});

it("sends no clear while the inbox is unavailable, reconnecting or reloading, and clears once it is current", async () => {
  const h = await harness();
  const refuses = async (why: string) => {
    assert.equal(h.value.canClear(id), false, why);
    await act(async () => { assert.equal(await h.value.clear(id), false, why); await h.value.clearAll("all"); });
    assert.equal(h.commands.length, 0, why);
    assert.deepEqual(shownIds(h.value), [id], `${why}: the row stays listed`);
  };
  await h.status({ state: "unavailable", error: ERROR }); await refuses("unavailable");
  await h.status({ state: "available", value: { state: "ready", pending: 0 } });
  for (const state of ["reconnecting", "degraded", "connecting", "stopped"] as const) { h.connect(state); await h.render(); await refuses(state); }
  h.connect("live"); h.reload(true); await h.render(); await refuses("reloading");
  h.reload(false); await h.render();
  assert.equal(h.value.canClear(id), true);
  await act(async () => { assert.equal(await h.value.clear(id), true); });
  assert.deepEqual(h.commands.map(command => command.type), ["notification-clear"]);
});

it("a repeating-failure notice lists in the bell without raising a toast, and a failure raises one", () => {
  const items = (kind: string) => {
    const { state } = inboxProjection(foldRows([row(kind)]), now);
    if (state.state !== "ready") throw new Error("inbox not ready");
    return state.items;
  };
  assert.equal(alertSwitch(items("repeating-failure")[0], NEUTRAL_PERSON_PREFERENCES.notifications), false);
  assert.equal(alertSwitch(items("run-failed")[0], NEUTRAL_PERSON_PREFERENCES.notifications), true);
});
