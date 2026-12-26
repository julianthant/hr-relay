// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { reviewMemory } from "../../../src/dashboard/state/ocr-review-command-state.js";
import { ROW_REVISION_WAIT_MS } from "../../../src/dashboard/state/row-wait.js";
import { LocalDateSchema } from "../../../src/rules/identity/ids.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";
import { SOURCE_RUN_ID } from "../../support/fixtures/ocr/source-pages.js";
import { button, changeInput, editorWorld, mountEditorHost, parentRow, saveEdits, stubEditorGlobals } from "../../support/helpers/dashboard/ocr-review-editor-world.js";

let root: Root | undefined;
beforeEach(stubEditorGlobals);
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const mountEditor = (h: ReturnType<typeof editorWorld>) => mountEditorHost(h, host => (root = createRoot(host)));
const hostedWorld = (lost = false) => editorWorld(lost, true, { parent: parentRow(40), lag: 0 });
const OTHER_DAY = LocalDateSchema.parse("2026-11-19");

it("refuses edits to a hosted review whose OCR editing version is stale", async () => {
  const h = editorWorld(false, true, { parent: parentRow(40), lag: 1 }), host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "Stale Edit"));
  await saveEdits();
  assert.equal(h.commands.length, 0);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, true);
  assert.equal(host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]?.disabled, true);
});

const HOSTS = ["batch", "child"] as const, EDITORS = ["mounted", "unmounted", "remounted"] as const;
const REPLIES = ["before-advance", "after-advance", "lost"] as const;
const LIFECYCLE = HOSTS.flatMap(host => EDITORS.flatMap(editor => REPLIES.map(reply => ({ host, editor, reply }))));
const REFRESHES = { "before-advance": 1, "after-advance": 0, lost: 0 } as const;

async function records(h: ReturnType<typeof editorWorld>, open: boolean) { await act(async () => h.openRecords(open)); await saveEdits(); }
async function passDeadline() { await act(async () => { await vi.advanceTimersByTimeAsync(ROW_REVISION_WAIT_MS * 2); }); }
const hasButton = (host: HTMLElement, label: string) => [...host.querySelectorAll("button")].some(candidate => candidate.textContent === label);
const runTargets = (h: ReturnType<typeof editorWorld>) => h.commands.map(request => request.family === "ocr-review" ? request.target.runId : request.family);
const discardedRecords = (h: ReturnType<typeof editorWorld>) => h.page().ocr?.revision.records.filter(record => record.discarded).length;

it("retries a failed refresh in place and enables fields only after a successful read", async () => {
  const h = editorWorld(), host = await mountEditor(h);
  const field = host.querySelector<HTMLInputElement>('input[name="contact.name"]');
  assert.ok(field);
  vi.spyOn(h.client, "runSection").mockRejectedValueOnce(new Error("Read failed"));
  await act(async () => h.externalChange());
  assert.equal(host.querySelector('[role="alert"]')?.textContent, "Could not refresh review");
  assert.equal(field.disabled, true);
  const retry = host.querySelector<HTMLButtonElement>('button[aria-label="Retry"]');
  assert.ok(retry);
  await act(async () => retry.click());
  assert.ok(host.querySelector('[role="alert"]') === null);
  assert.ok(host.querySelector('input[name="contact.name"]') === field);
  assert.equal(field.disabled, false);
  assert.equal(h.commands.length, 0);
});

it("keeps the uncertain draft and recovery in place when a review refresh fails", async () => {
  const h = editorWorld(true), host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "Avery Lee"));
  await saveEdits();
  assert.ok(hasButton(host, "Check result"));
  const read = vi.spyOn(h.client, "runSection").mockRejectedValueOnce(new Error("Read failed"));
  await act(async () => h.externalChange());
  assert.equal(read.mock.calls.length, 1);
  assert.match(host.textContent ?? "", /Could not refresh review/u);
  assert.doesNotMatch(host.textContent ?? "", /Could not load review/u);
  assert.ok(hasButton(host, "Check result"));
  const field = host.querySelector<HTMLInputElement>('input[name="contact.name"]');
  assert.equal(field?.value, "Avery Lee");
  assert.equal(field?.disabled, true);
  assert.equal(button(host, "Approve records").disabled, true);
  assert.equal(button(host, "Discard").disabled, true);
  assert.equal(h.commands.length, 1);
});

it.each(LIFECYCLE)("keeps one OCR command lifecycle for a $host editor that is $editor when the reply is $reply", async ({ host, editor, reply }) => {
  const h = hostedWorld(reply === "lost");
  h.showParent(host === "batch");
  const shown = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => changeInput(shown, "contact.name", "Lifecycle Edit"));
  await saveEdits();
  if (editor !== "mounted") await records(h, false);
  if (editor === "remounted") { h.showParent(host !== "batch"); await records(h, true); }
  if (reply === "after-advance") await act(async () => h.resumeRefresh());
  if (editor !== "unmounted") {
    assert.match(shown.textContent ?? "", /Pending/u);
    assert.ok(shown.querySelector('[role="alert"]') === null);
    assert.equal(shown.querySelector('[role="status"].sr-only')?.textContent, "Pending");
  }
  await act(async () => release());
  await saveEdits();
  await passDeadline();
  assert.equal(h.dayRefreshes(), REFRESHES[reply]);
  if (editor === "unmounted") await records(h, true);
  await passDeadline();
  assert.deepEqual(runTargets(h), [SOURCE_RUN_ID]);
  assert.equal(h.dayRefreshes(), REFRESHES[reply]);
  assert.equal(hasButton(shown, "Check result"), reply === "lost");
  assert.equal(shown.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]?.disabled === false, reply === "after-advance");
});

it("keeps one row deadline from the confirming save through same-scope binding churn", async () => {
  const h = hostedWorld(), shown = await mountEditor(h);
  h.pauseRefresh();
  await act(async () => changeInput(shown, "contact.name", "Churned Edit"));
  await saveEdits();
  assert.equal(h.commands.length, 1);
  await act(async () => { await vi.advanceTimersByTimeAsync(ROW_REVISION_WAIT_MS * 0.6); });
  await act(async () => h.churnBinding());
  await act(async () => { await vi.advanceTimersByTimeAsync(ROW_REVISION_WAIT_MS * 0.6); });
  assert.equal(h.dayRefreshes(), 1);
  await passDeadline();
  assert.equal(h.dayRefreshes(), 1);
});

it.each(["closed", "switched"] as const)("dispatches one save when Records is %s during the autosave debounce", async change => {
  const h = hostedWorld();
  h.showParent(true);
  const shown = await mountEditor(h);
  await act(async () => changeInput(shown, "contact.name", "Debounced Edit"));
  await act(async () => h.openRecords(false));
  if (change === "switched") { h.showParent(false); await act(async () => h.openRecords(true)); }
  await saveEdits();
  await passDeadline();
  assert.deepEqual(runTargets(h), [SOURCE_RUN_ID]);
  assert.match(JSON.stringify(h.commands[0]), /Debounced Edit/u);
});

it.each(["reply-first", "advance-first"] as const)("finishes footer Discard for every record after Records closes when the %s arrives", async order => {
  const h = hostedWorld(), shown = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => button(shown, "Discard").click());
  await saveEdits();
  await records(h, false);
  if (order === "advance-first") await act(async () => h.resumeRefresh());
  await act(async () => release());
  await saveEdits();
  if (order === "reply-first") await act(async () => h.resumeRefresh());
  await saveEdits();
  await passDeadline();
  assert.deepEqual(h.commands.map(request => request.type), ["discard-ocr-record", "discard-ocr-record"]);
  assert.equal(discardedRecords(h), 2);
  assert.equal(h.dayRefreshes(), 0);
});

it.each(["refresh", "day-round-trip"] as const)("finishes a closed review's footer Discard under the same-day request that replaces it after a %s", async replacement => {
  const h = hostedWorld(), shown = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => button(shown, "Discard").click());
  await saveEdits();
  await records(h, false);
  await act(async () => release());
  await saveEdits();
  if (replacement === "refresh") await passDeadline();
  else { await act(async () => h.switchDay(OTHER_DAY)); await act(async () => h.switchDay(FIXTURE_DAY_WIRE.day)); }
  await saveEdits();
  assert.equal(h.commands.length, 1);
  await act(async () => h.resumeRefresh());
  await saveEdits();
  await passDeadline();
  assert.deepEqual(h.commands.map(request => request.type), ["discard-ocr-record", "discard-ocr-record"]);
  assert.equal(discardedRecords(h), 2);
  assert.equal(h.dayRefreshes(), replacement === "refresh" ? 1 : 0);
  await records(h, true);
  await saveEdits();
  assert.equal(h.commands.length, 2);
  assert.equal(hasButton(shown, "Discard local changes"), false);
});

it("finishes a closed review's footer Discard after its day host remounts under StrictMode effect replay", async () => {
  const h = hostedWorld(), shown = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => button(shown, "Discard").click());
  await saveEdits();
  await records(h, false);
  await act(async () => release());
  await saveEdits();
  await act(async () => root?.unmount());
  const host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  const remounted = root;
  await act(async () => remounted.render(createElement(StrictMode, null, createElement(h.Harness))));
  await act(async () => h.resumeRefresh());
  await saveEdits();
  await passDeadline();
  assert.deepEqual(h.commands.map(request => request.type), ["discard-ocr-record", "discard-ocr-record"]);
  assert.equal(discardedRecords(h), 2);
});

it.each(["after", "before"] as const)("settles and forgets a closed review's row watch when its day request retires %s the confirming reply", async reply => {
  const h = hostedWorld(), shown = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => changeInput(shown, "contact.name", "Day A Edit"));
  await saveEdits();
  assert.equal(h.commands.length, 1);
  if (reply === "after") { await act(async () => release()); await saveEdits(); }
  await records(h, false);
  await act(async () => h.switchDay(OTHER_DAY));
  if (reply === "before") { await act(async () => release()); await saveEdits(); }
  await passDeadline();
  assert.equal(h.dayRefreshes(), 0);
  const held = reviewMemory({ client: h.client, runId: SOURCE_RUN_ID, epoch: h.epoch, actor: h.actor, day: FIXTURE_DAY_WIRE.day });
  assert.equal(held.confirmed, undefined);
  assert.equal(held.watch, undefined);
});

it("refreshes once when a reset live request first serves the pre-save row after the deadline", async () => {
  const h = hostedWorld(), shown = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => changeInput(shown, "contact.name", "Reset Correction"));
  await saveEdits();
  await records(h, false);
  await act(async () => h.resetStream());
  await act(async () => release());
  await saveEdits();
  await passDeadline();
  assert.equal(h.dayRefreshes(), 0);
  await act(async () => h.serveStaleDay());
  assert.equal(h.dayRefreshes(), 1);
  await passDeadline();
  assert.deepEqual(runTargets(h), [SOURCE_RUN_ID]);
  assert.equal(h.dayRefreshes(), 1);
});

it.each(["reset", "failed"] as const)("holds a closed review's debounced save while the day stream is %s", async stream => {
  const h = hostedWorld();
  h.showParent(true);
  const shown = await mountEditor(h);
  await act(async () => changeInput(shown, "contact.name", "Held Edit"));
  await act(async () => h.openRecords(false));
  await act(async () => (stream === "reset" ? h.resetStream() : h.failStream()));
  await saveEdits();
  await passDeadline();
  assert.equal(h.commands.length, 0);
  if (stream === "failed") return;
  await act(async () => h.resumeRefresh());
  await saveEdits();
  assert.equal(h.commands.length, 1);
  assert.match(JSON.stringify(h.commands[0]), /Held Edit/u);
});

it("finishes footer Discard after a fallback refresh while Records is open and Records closes before the refreshed row", async () => {
  const h = hostedWorld(), shown = await mountEditor(h);
  h.pauseRefresh();
  await act(async () => button(shown, "Discard").click());
  await saveEdits();
  assert.equal(h.commands.length, 1);
  await passDeadline();
  assert.equal(h.dayRefreshes(), 1);
  await records(h, false);
  await act(async () => h.resumeRefresh());
  await saveEdits();
  await passDeadline();
  assert.deepEqual(h.commands.map(request => request.type), ["discard-ocr-record", "discard-ocr-record"]);
  assert.equal(discardedRecords(h), 2);
  assert.equal(h.dayRefreshes(), 1);
});

it.each(["connecting", "stale"] as const)("settles a footer Discard reply under the binding reopened across a day round trip while it is %s", async reopened => {
  const h = hostedWorld(), shown = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => button(shown, "Discard").click());
  await saveEdits();
  await records(h, false);
  await act(async () => h.switchDay(OTHER_DAY));
  await act(async () => h.switchDay(FIXTURE_DAY_WIRE.day));
  await records(h, true);
  if (reopened === "stale") await act(async () => h.serveStaleDay());
  await act(async () => release());
  await saveEdits();
  if (reopened === "stale") await passDeadline();
  await records(h, false);
  await act(async () => h.resumeRefresh());
  await saveEdits();
  await passDeadline();
  assert.deepEqual(h.commands.map(request => request.type), ["discard-ocr-record", "discard-ocr-record"]);
  assert.equal(discardedRecords(h), 2);
  assert.equal(h.dayRefreshes(), reopened === "stale" ? 1 : 0);
});

it("refreshes once when a connecting replacement request first serves the pre-save row after the reply", async () => {
  const h = hostedWorld(), shown = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => changeInput(shown, "contact.name", "Held Correction"));
  await saveEdits();
  await records(h, false);
  await act(async () => h.switchDay(OTHER_DAY));
  await act(async () => h.switchDay(FIXTURE_DAY_WIRE.day));
  await records(h, true);
  await act(async () => release());
  await saveEdits();
  await act(async () => h.serveStaleDay());
  assert.equal(h.dayRefreshes(), 0);
  await passDeadline();
  assert.deepEqual(runTargets(h), [SOURCE_RUN_ID]);
  assert.equal(h.dayRefreshes(), 1);
});

it("keeps a retained draft bound to its own day when Records opens on another day", async () => {
  const h = hostedWorld(), shown = await mountEditor(h);
  await act(async () => changeInput(shown, "contact.name", "Day A Draft"));
  await act(async () => h.resetStream());
  await records(h, false);
  assert.equal(h.commands.length, 0);
  await act(async () => h.switchDay(OTHER_DAY));
  await records(h, true);
  await act(async () => h.resumeRefresh());
  await saveEdits();
  await passDeadline();
  assert.equal(h.commands.length, 0);
});
