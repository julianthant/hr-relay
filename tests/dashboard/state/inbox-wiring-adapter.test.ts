// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it } from "vitest";
import { foldRows, inboxProjection, notificationPolicy, notificationTargetMatches } from "../../../src/dashboard/state/inbox-wiring-adapter.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../src/models/dashboard/projection.js";
import { notificationWireOf } from "../../../src/models/dashboard/notification-wire.js";
import { NotificationRecordSchema } from "../../../src/models/notifications/notifications.js";
import { projectNotificationTrigger } from "../../../src/rules/notifications/notification-triggers.js";
import { FailureIdSchema, RunIdSchema } from "../../../src/rules/identity/ids.js";
import { NotificationCommandRequestSchema, CommandResultSchema } from "../../../src/rules/commands/commands.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";
import { verifyShellCommandEffect } from "../../../src/dashboard/app/commands/command-dispatch.js";
import { ERROR, failureId, firstItem, harness, id, now, openItem, publication, row, runId, targetOf, tick, unmountInboxHarness } from "../../support/helpers/dashboard/inbox-wiring-harness.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(unmountInboxHarness);
it("uses source policies and exact target kinds for inbox items", () => {
  const kinds = ["run-failed", "subject-mismatch", "gate-opened", "write-parked", "repeating-failure", "storage-degraded", "verified-done", "backfill-gap"];
  assert.deepEqual(kinds.map(kind => notificationPolicy(row(kind))?.tone), ["danger", "danger", "warning", "warning", "danger", "warning", "positive", undefined]);
  const unsourced = row("run-failed", { sourceEvent: { state: "unavailable" } });
  assert.equal(notificationPolicy(unsourced), undefined);
  assert(notificationTargetMatches(row(), { kind: "storage" }));
  assert.equal(notificationTargetMatches(row(), { kind: "run", runId: FIXTURE_DAY_WIRE.queueSurfaces[0].runId, day: "2026-08-03" }), false);
  const host = RunIdSchema.parse("00000000-0000-4000-8000-000000000999");
  const linkedRunId = RunIdSchema.parse(runId);
  assert(notificationTargetMatches(row("gate-opened"), { kind: "run", runId: host, day: "2026-08-03", linkedRunId }), "a delegated run opens its host run");
  assert(notificationTargetMatches(row("run-failed"), { kind: "run", runId: host, day: "2026-08-03", linkedRunId }));
  assert.equal(notificationTargetMatches(row("gate-opened"), { kind: "run", runId: host, day: "2026-08-03" }), false, "a host run that names no linked run is another run");
  assert.equal(notificationTargetMatches(row("gate-opened"), { kind: "run", runId: linkedRunId, day: "2026-08-03", linkedRunId: host }), false);
  assert.equal(notificationTargetMatches(row("gate-opened"), { kind: "failure", runId: host, failureId: FailureIdSchema.parse(failureId), day: "2026-08-03" }), false);
});
it("shows retained failed-run workflow and reason without unavailable text or an inferred source policy", () => {
  const summary = "UCPath could not be reached.";
  const retained = row("run-failed", { title: "Run failed", summary,
    context: { state: "workflow-only", workflow: "Onboarding" }, sourceEvent: { state: "unavailable" } });
  const projection = inboxProjection(foldRows([retained]), now);
  assert(projection.state.state === "ready");
  const item = projection.state.items[0];
  assert.equal(item.workflow, "Onboarding");
  assert.equal(item.subject, "");
  assert.equal(item.detail, summary);
  assert.equal(notificationPolicy(retained), undefined);

  const unavailable = inboxProjection(foldRows([retained, row("run-failed", { notificationId: failureId, summary, context: { state: "unavailable" } })]), now);
  assert(unavailable.state.state === "ready");
  assert.equal(unavailable.state.items[1].subject, "");
  assert.equal(unavailable.state.items[1].detail, summary);
});
it("folds a failure repeated across runs into one item per workflow, person and failure text, with its repeating notice", () => {
  const other = "00000000-0000-4000-8000-000000000555";
  const failed = (n: string, at: string, extra: Record<string, unknown> = {}) => row("run-failed", { notificationId: n, title: "Run failed", summary: "UCPath could not be reached.", occurredAt: at, ...extra });
  const rows = [failed("00000000-0000-4000-8000-0000000000a1", "2026-08-03T15:00:00.000Z"), failed("00000000-0000-4000-8000-0000000000a2", "2026-08-03T16:30:00.000Z", { readState: "read", state: "read" }),
    failed("00000000-0000-4000-8000-0000000000a3", "2026-08-03T16:00:00.000Z", { link: { kind: "failure", runId: other, failureId } }),
    row("repeating-failure", { notificationId: "00000000-0000-4000-8000-0000000000a4", title: "Repeating failure", occurredAt: "2026-08-03T16:45:00.000Z", link: { kind: "failure", runId: other, failureId } }),
    failed("00000000-0000-4000-8000-0000000000a5", "2026-08-03T15:30:00.000Z", { context: { state: "available", subject: "Another person", workflow: "Person Lookup" } }),
    failed("00000000-0000-4000-8000-0000000000a6", "2026-08-03T15:15:00.000Z", { summary: "Kuali could not be reached." }),
    row("gate-opened", { notificationId: "00000000-0000-4000-8000-0000000000a7", title: "Run waiting", occurredAt: "2026-08-03T14:30:00.000Z" }),
    row("gate-opened", { notificationId: "00000000-0000-4000-8000-0000000000a8", title: "Run waiting", occurredAt: "2026-08-03T14:15:00.000Z", link: { kind: "run", runId: other } }),
    row("storage-degraded", { notificationId: "00000000-0000-4000-8000-0000000000b1", occurredAt: "2026-08-03T14:00:00.000Z" }), row("storage-degraded", { notificationId: "00000000-0000-4000-8000-0000000000b2", occurredAt: "2026-08-03T13:00:00.000Z", count: 5 })];
  const projection = inboxProjection(foldRows(rows), now);
  assert(projection.state.state === "ready");
  assert.deepEqual(projection.state.items.map(item => [item.id, item.title, item.count, item.age, item.read]), [
    ["00000000-0000-4000-8000-0000000000a2", "Run failed", 3, "30 min ago", false],
    ["00000000-0000-4000-8000-0000000000a5", "Run failed", undefined, "1 hr ago", false],
    ["00000000-0000-4000-8000-0000000000a6", "Run failed", undefined, "1 hr ago", false],
    ["00000000-0000-4000-8000-0000000000a7", "Run waiting", undefined, "2 hr ago", false],
    ["00000000-0000-4000-8000-0000000000a8", "Run waiting", undefined, "2 hr ago", false],
    ["00000000-0000-4000-8000-0000000000b1", "Notification", 6, "3 hr ago", false]]);
  assert.deepEqual(foldRows(rows)[0].map(entry => entry.notificationId.slice(-2)), ["a2", "a4", "a3", "a1"]);
});
it.each([
  { kind: "gate-opened", summary: undefined, text: "Waiting for review", first: true },
  { kind: "write-parked", summary: undefined, text: "Save not confirmed", first: true },
  { kind: "verified-done", summary: undefined, text: "Done", first: undefined },
  { kind: "run-failed", summary: "UCPath sign-in failed.", text: "UCPath sign-in failed", first: true },
  { kind: "run-failed", summary: "UCPath could not be reached.", text: "UCPath could not be reached", first: undefined },
])("reads a stored $kind notice as $text and says whether it stands first", ({ kind, summary, text, first }) => {
  const { state } = inboxProjection(foldRows([row(kind, summary === undefined ? {} : { title: "Run failed", summary })]), now);
  assert(state.state === "ready");
  assert.deepEqual(state.items.map(item => [item.event, item.first]), [[{ kind, text }, first]]);
});
it("keeps the same failure of one person in a live run and a dry run as two items", () => {
  const live = "00000000-0000-4000-8000-000000000551", dry = "00000000-0000-4000-8000-000000000552";
  const failed = (notificationId: string, run: string) => row("run-failed", { notificationId, title: "Run failed", summary: "UCPath could not be reached.",
    link: { kind: "failure", runId: run, failureId } });
  const rows = [failed("00000000-0000-4000-8000-0000000000e1", live), failed("00000000-0000-4000-8000-0000000000e2", dry)];
  const modesOf = (second: "live" | "dry-run") => {
    const modes = new Map<string, "live" | "dry-run">([[live, "live"], [dry, second]]);
    const { state } = inboxProjection(foldRows(rows, modes), now, { modes });
    assert(state.state === "ready");
    return state.items.map(item => [item.mode, item.count]);
  };
  assert.deepEqual(modesOf("dry-run"), [["live", undefined], ["dry-run", undefined]]);
  assert.deepEqual(modesOf("live"), [["live", 2]]);
});
it("keeps failures of different unavailable workflows apart even when their labels and text match", () => {
  const other = "00000000-0000-4000-8000-000000000555";
  const failed = (n: string, run: string) => row("run-failed", { notificationId: n, title: "Run failed", summary: "UCPath could not be reached.",
    context: { state: "available", subject: "Exact subject", workflow: UNAVAILABLE_WORKFLOW_LABEL }, link: { kind: "failure", runId: run, failureId } });
  const rows = [failed("00000000-0000-4000-8000-0000000000c1", runId), failed("00000000-0000-4000-8000-0000000000c2", other)];
  assert.deepEqual(foldRows(rows).map(group => group.map(entry => entry.notificationId.slice(-2))), [["c1"], ["c2"]]);
});

it("marks an item read through every unread row it stands for, across runs", async () => {
  const other = "00000000-0000-4000-8000-000000000555", newer = "00000000-0000-4000-8000-0000000000d2", older = "00000000-0000-4000-8000-0000000000d1", repeating = "00000000-0000-4000-8000-0000000000d3";
  const rows = [row("run-failed", { notificationId: older, title: "Run failed", occurredAt: "2026-08-03T16:00:00.000Z" }),
    row("run-failed", { notificationId: newer, title: "Run failed", occurredAt: "2026-08-03T16:30:00.000Z", link: { kind: "failure", runId: other, failureId } }),
    row("repeating-failure", { notificationId: repeating, title: "Repeating failure", occurredAt: "2026-08-03T16:20:00.000Z" })];
  const h = await harness(); h.setRows(rows);
  await act(async () => { h.listeners[0](publication(rows[1])); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert(h.value.state.state === "ready");
  assert.deepEqual(h.value.state.items.map(item => [item.id, item.count, item.read]), [[newer, 2, false]]);
  assert.deepEqual(await openItem(h.value), ["opened"]);
  assert.deepEqual(h.commands.map(command => "notificationId" in command.target ? command.target.notificationId : ""), [newer, repeating, older]);
  assert(h.value.state.state === "ready");
  assert.deepEqual(h.value.state.items.map(item => [item.id, item.read]), [[newer, true]]);
});
it("keeps a folded item unread while any repeat is unread, and marking it read confirms every unread repeat", async () => {
  const older = "00000000-0000-4000-8000-0000000000c1", newer = "00000000-0000-4000-8000-0000000000c2";
  const repeats = [row("storage-degraded", { notificationId: older, occurredAt: "2026-08-03T16:00:00.000Z" }),
    row("storage-degraded", { notificationId: newer, occurredAt: "2026-08-03T16:30:00.000Z", readState: "read", state: "read" })];
  const folded = inboxProjection(foldRows(repeats), now);
  assert(folded.state.state === "ready");
  assert.deepEqual(folded.state.items.map(item => [item.id, item.read]), [[newer, false]]);
  const h = await harness(); h.setRows(repeats);
  await act(async () => { h.listeners[0](publication(repeats[1])); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.deepEqual(await openItem(h.value), ["opened"]);
  assert.deepEqual(h.commands.map(command => "notificationId" in command.target ? command.target.notificationId : ""), [newer, older]);
});
it("withholds raw subject-mismatch summaries when source evidence is unavailable", () => {
  const projected = projectNotificationTrigger({ kind: "subject-mismatch", runId, workflowId: "person-lookup", failureId, failureFingerprint: "f".repeat(64) });
  const record = NotificationRecordSchema.parse({ ...projected, notificationId: id, actorId: "local-operator", status: "unread", snooze: { state: "not-snoozed" },
    count: 1, version: 1, lastSeenAt: now, createdAt: now, updatedAt: now });
  assert(record.summary.includes(runId));
  for (const state of ["available", "unavailable"] as const) {
    const source = state === "available" ? { state, kind: "subject-mismatch" } : { state };
    const wire = notificationWireOf(record, Date.parse(now), { context: { state: "workflow-only", workflow: "Person Lookup" }, sourceEvent: source });
    const projection = inboxProjection(foldRows([wire]), now);
    assert(projection.state.state === "ready");
    const item = projection.state.items[0];
    assert.equal(item.workflow, "Person Lookup");
    assert.equal(item.detail, state === "available"
      ? "The subject identity did not match."
      : "");
    assert.equal(item.detail.includes(runId), false);
    if (state === "unavailable") assert.equal(notificationPolicy(wire), undefined);
  }
});
it("confirms a read only through matching shared readback", async () => {
  const h = await harness();
  assert.deepEqual(await openItem(h.value), ["opened"]);
  assert.deepEqual(h.commands.map(command => [command.type, command.requestedBy, "payload" in command]), [["notification-read", "local-operator", false]]);
  assert.equal(firstItem(h.value).read, true);
});
it("retains uncertain command identity without automatic or repeated read retry", async () => {
  const h = await harness(); h.lose();
  assert.deepEqual(await openItem(h.value), ["opened"]);
  const original = h.binding.executor.retainedAttempts()[0]; assert.equal(original.outcome?.kind, "uncertain");
  assert.deepEqual(await openItem(h.value), ["opened"]);
  assert.equal(firstItem(h.value).read, false);
  assert.equal(h.commands.length, 1); assert.equal(h.binding.executor.retainedAttempts()[0].request.commandId, original.request.commandId);
});
it("marks a deleted run on its own item, opens nothing and leaves it unread", async () => {
  const h = await harness(); const completed = row("verified-done"); h.setRows([completed]);
  await act(async () => { h.listeners[0](publication(completed)); await new Promise(resolve => setTimeout(resolve, 0)); });
  h.refuseTarget();
  const item = h.value.state.state === "ready" ? h.value.state.items[0] : undefined; assert(item);
  assert.equal(item.gone, undefined);
  await act(async () => {
    h.value.open(item, { navigate: () => assert.fail("must not navigate"), opened: () => assert.fail("must not open"),
      refused: () => assert.fail("a deleted run is item state, not a refusal"), current: () => true, ignored: () => {}, signal: new AbortController().signal });
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  assert(h.value.state.state === "ready");
  assert.deepEqual(h.value.state.items.map(entry => [entry.id, entry.gone, entry.read]), [[item.id, true, false]]);
  assert.equal(h.commands.length, 0);
});

it("revokes the provider navigation callback when the canonical target changes", async () => {
  const h = await harness();
  const pending: { current: () => boolean; complete: () => void }[] = [];
  await act(async () => {
    h.value.open(firstItem(h.value), {
      navigate: (_target, complete, _refused, attempt) => {
        pending.push({ current: attempt.current, complete });
      },
      opened: () => assert.fail("the obsolete notification must not open"),
      refused: message => assert.fail(message),
      current: () => true,
      ignored: () => {},
      signal: new AbortController().signal,
    });
  });
  assert.equal(pending.length, 1);
  const [{ current, complete }] = pending;
  assert.equal(current(), true);
  h.setRows([row("gate-opened")]);
  await h.render();
  assert.equal(firstItem(h.value).id, id);
  assert.equal(current(), false);
  await act(async () => complete());
  assert.deepEqual(h.commands, []);
});

it("checks the carried target of a published notice that has no source policy and says so when it is refused", async () => {
  const h = await harness(); const bare = row("run-failed", { title: "Run failed", context: { state: "unavailable" }, sourceEvent: { state: "unavailable" } });
  assert.equal(notificationPolicy(bare), undefined);
  await act(async () => { h.listeners[0](publication(bare, 1, bare, targetOf(bare, true))); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.deepEqual(h.requests, [], "the target rides the publication");
  assert.match(h.value.notice, /This notification’s target is gone\. Refresh the inbox\./u);
});
it("refuses foreign actor and wrong revision in shared notification readback", async () => {
  const h = await harness();
  const request = NotificationCommandRequestSchema.parse({ commandId: crypto.randomUUID(), requestedAt: now, requestedBy: "local-operator", source: "dashboard", family: "notification", type: "notification-read", target: { notificationId: id, actorId: "local-operator", expectedVersion: 1 } });
  const reply = CommandResultSchema.parse({ state: "applied", commandId: request.commandId, affectedTargets: [{ family: "notification", notificationId: id }] });
  assert.equal((await verifyShellCommandEffect(h.client, "2026-08-03", request, reply)).state, "mismatch", "a bare acknowledgment is insufficient");
  for (const [actorId, revision] of [["local-operator", 3], ["other-operator", 2]] as const) {
    const result = CommandResultSchema.parse({ ...reply, notificationReceipt: { actorId, changes: [{ notificationId: id, revision }] } });
    assert.equal((await verifyShellCommandEffect(h.client, "2026-08-03", request, result)).state, "mismatch");
  }
});

it("keeps mock mode disconnected from inbox reads, writes and publications", async () => {
  const h = await harness(false);
  assert.equal(h.requests.length, 0); assert.equal(h.listeners.length, 0);
  assert.deepEqual(await openItem(h.value), ["ignored"]);
  assert.equal(h.requests.length, 0);
});

it("read-all names every listed unread notice in one command without counting a stream replay gap as unread", async () => {
  const h = await harness();
  const second = "00000000-0000-4000-8000-000000000112";
  const extra = Array.from({ length: 23 }, (_, index) => row("storage-degraded", { notificationId: `00000000-0000-4000-8000-${String(200 + index).padStart(12, "0")}` }));
  h.setRows([row(), row("storage-degraded", { notificationId: second }), ...extra, row("backfill-gap", { notificationId: "00000000-0000-4000-8000-000000000113" })]);
  await act(async () => { h.listeners[0](publication(row(), 1)); await new Promise(resolve => setTimeout(resolve, 0)); });
  await act(async () => h.value.readAll());
  assert.equal(h.commands.length, 1);
  const command = h.commands[0]; assert.equal(command.family, "notification");
  if (command.family !== "notification" || !("members" in command.target)) throw new Error("collection command required");
  assert.equal(command.type, "notification-read-listed");
  assert.equal(command.target.matchingCount, 25);
  assert.deepEqual(command.target.members.map(row => [row.notificationId, row.expectedVersion]), [[id, 1], [second, 1], ...extra.map(row => [row.notificationId, 1])]);
  assert.equal(h.value.state.state, "ready"); if (h.value.state.state === "ready") assert(h.value.state.items.every(item => item.read));
  assert.equal(h.value.notice, "");
});

it("shows stored notifications without a history warning after a dashboard stream replay gap", async () => {
  const h = await harness();
  const retained = row("backfill-gap", { notificationId: "00000000-0000-4000-8000-000000000112", readOnlyHistory: true });
  h.setRows([row("storage-degraded", { sourceEvent: { state: "unavailable" } }), retained]);
  await h.render();
  assert.equal(firstItem(h.value).id, id);
  assert.equal(h.value.notice, "");

  const arriving = row("backfill-gap", { notificationId: "00000000-0000-4000-8000-000000000113" });
  await act(async () => { h.listeners[0](publication(arriving)); });
  assert.equal(firstItem(h.value).id, id);
  assert.equal(h.value.notice, "");
});

it("names missing completion receipts and clears the warning when notification sources recover", async () => {
  const h = await harness();
  await h.status({ state: "available", value: { state: "failed", code: "NOTIFICATION_RECEIPT_MISSING", pending: 1 } });
  assert.equal(h.value.notice, "Some earlier notifications could not be loaded.");
  assert.equal(firstItem(h.value).id, id);

  await h.status({ state: "available", value: { state: "ready", pending: 0 } });
  assert.equal(h.value.notice, "");
});

it("shows a first status that could not be read with the day's rows, controls off, and recovers when the retry delivers it", async () => {
  const h = await harness(true, true);
  assert.equal(h.value.state.state, "ready", "the rows come from the day, not the failed read");
  assert.match(h.value.notice, /could not load/);
  let opened = false;
  await act(async () => {
    await h.value.readAll();
    h.value.open(firstItem(h.value), { navigate: () => { opened = true; }, opened: () => {}, refused: () => {}, current: () => true, ignored: () => {}, signal: new AbortController().signal });
    await tick();
  });
  assert.equal(h.commands.length, 0); assert.equal(opened, false); assert.deepEqual(h.requests, []);

  await h.status({ state: "available", value: { state: "ready", pending: 0 } });

  assert.doesNotMatch(h.value.notice, /could not load/);
  assert.deepEqual(await openItem(h.value), ["opened"]);
  assert.deepEqual(h.commands.map(command => command.type), ["notification-read"]);
  assert.equal(firstItem(h.value).read, true);
});

it("keeps the rows display-only when a status update cannot be read, then takes the retried status", async () => {
  const h = await harness();
  const loaded = h.value.state;
  await h.status({ state: "unavailable", error: ERROR });
  assert.deepEqual(h.value.state, loaded);
  assert.match(h.value.notice, /could not load/);
  assert.deepEqual(await openItem(h.value), ["ignored"]);
  assert.equal(h.commands.length, 0);

  await h.status({ state: "available", value: { state: "failed", code: "NOTIFICATION_OBSERVATION_FAILED", pending: 1 } });

  assert.doesNotMatch(h.value.notice, /could not load/);
  assert.equal(h.value.notice, "Some notifications may be missing.");
  assert.deepEqual(await openItem(h.value), ["opened"]);
  assert.equal(h.commands.length, 1);
  assert.equal(firstItem(h.value).read, true);
});

it("shows the rows as pending with controls off until the stream delivers the status", async () => {
  const h = await harness(true, false, false);
  assert.equal(h.value.state.state, "ready");
  assert.match(h.value.notice, /Refreshing notifications/u);
  assert.deepEqual(await openItem(h.value), ["ignored"]);
  assert.deepEqual(h.commands, []);
  await h.status({ state: "available", value: { state: "ready", pending: 0 } });
  assert.equal(h.value.notice, "");
  assert.deepEqual(await openItem(h.value), ["opened"]);
  assert.equal(firstItem(h.value).read, true);
});
