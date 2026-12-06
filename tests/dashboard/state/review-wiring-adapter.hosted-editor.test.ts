// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { ROW_REVISION_WAIT_MS } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { SOURCE_RUN_ID } from "../../support/fixtures/ocr/source-pages.js";
import { button, changeInput, editorWorld, mountEditorHost, parentRow, saveEdits, stubEditorGlobals } from "../../support/helpers/dashboard/ocr-review-editor-world.js";

let root: Root | undefined;
beforeEach(stubEditorGlobals);
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const mountEditor = (h: ReturnType<typeof editorWorld>) => mountEditorHost(h, host => (root = createRoot(host)));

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

async function closeEditor(host: HTMLElement) {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
}
async function passDeadline() { await act(async () => { await vi.advanceTimersByTimeAsync(ROW_REVISION_WAIT_MS * 2); }); }
const hasButton = (host: HTMLElement, label: string) => [...host.querySelectorAll("button")].some(candidate => candidate.textContent === label);
const feedbackShows = (host: HTMLElement, text: string) => (host.textContent ?? "").includes(text);
const REFRESHES = { "before-advance": 1, "after-advance": 0, lost: 0 } as const;

it.each(LIFECYCLE)("keeps one OCR command lifecycle for a $host editor that is $editor when the reply is $reply", async ({ host, editor, reply }) => {
  const h = editorWorld(reply === "lost", true, { parent: parentRow(40), lag: 0 });
  h.showParent(host === "batch");
  const first = await mountEditor(h);
  let shown: HTMLElement | undefined = first;
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => changeInput(first, "contact.name", "Lifecycle Edit"));
  await saveEdits();
  if (editor !== "mounted") { await closeEditor(first); shown = undefined; }
  if (editor === "remounted") {
    h.showParent(host !== "batch");
    shown = await mountEditor(h);
  }
  if (reply === "after-advance") await act(async () => h.resumeRefresh());
  if (shown !== undefined) assert.ok(feedbackShows(shown, "Pending"));
  await act(async () => release());
  await saveEdits();
  await passDeadline();
  assert.equal(h.dayRefreshes(), REFRESHES[reply]);
  shown ??= await mountEditor(h);
  await passDeadline();
  assert.deepEqual(h.commands.map(request => request.family === "ocr-review" ? request.target.runId : request.family), [SOURCE_RUN_ID]);
  assert.equal(h.dayRefreshes(), REFRESHES[reply]);
  assert.equal(hasButton(shown, "Check result"), reply === "lost");
  assert.equal(shown.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]?.disabled, reply !== "after-advance");
});

it("keeps one row deadline from the confirming save through same-scope binding churn", async () => {
  const h = editorWorld(false, true, { parent: parentRow(40), lag: 0 }), shown = await mountEditor(h);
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
  const h = editorWorld(false, true, { parent: parentRow(40), lag: 0 });
  h.showParent(true);
  const shown = await mountEditor(h);
  await act(async () => changeInput(shown, "contact.name", "Debounced Edit"));
  await closeEditor(shown);
  if (change === "switched") { h.showParent(false); await mountEditor(h); }
  await saveEdits();
  await passDeadline();
  assert.deepEqual(h.commands.map(request => request.family === "ocr-review" ? request.target.runId : request.family), [SOURCE_RUN_ID]);
  assert.match(JSON.stringify(h.commands[0]), /Debounced Edit/u);
});

it.each(["reply-first", "advance-first"] as const)("finishes footer Discard for every record after Records closes when the %s arrives", async order => {
  const h = editorWorld(false, true, { parent: parentRow(40), lag: 0 }), shown = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => button(shown, "Discard").click());
  await saveEdits();
  await closeEditor(shown);
  if (order === "advance-first") await act(async () => h.resumeRefresh());
  await act(async () => release());
  await saveEdits();
  if (order === "reply-first") await act(async () => h.resumeRefresh());
  await saveEdits();
  await passDeadline();
  assert.deepEqual(h.commands.map(request => request.type), ["discard-ocr-record", "discard-ocr-record"]);
  assert.equal(new Set(h.commands.map(request => request.family === "ocr-review" && "recordId" in request.payload ? request.payload.recordId : "")).size, 2);
  assert.ok(h.page().ocr?.revision.records.every(record => record.discarded));
  assert.equal(h.dayRefreshes(), 0);
});

it("releases a closed review's row refresh when the dashboard switches day before the deadline", async () => {
  const h = editorWorld(false, true, { parent: parentRow(40), lag: 0 }), shown = await mountEditor(h);
  h.pauseRefresh();
  await act(async () => changeInput(shown, "contact.name", "Day A Edit"));
  await saveEdits();
  assert.equal(h.commands.length, 1);
  await closeEditor(shown);
  await act(async () => h.switchDay());
  await passDeadline();
  assert.equal(h.dayRefreshes(), 0);
});

it("holds a closed review's debounced save across a stream reset until matching authority is served", async () => {
  const h = editorWorld(false, true, { parent: parentRow(40), lag: 0 });
  h.showParent(true);
  const shown = await mountEditor(h);
  await act(async () => changeInput(shown, "contact.name", "Reset Edit"));
  await closeEditor(shown);
  await act(async () => h.resetStream());
  await saveEdits();
  await passDeadline();
  assert.equal(h.commands.length, 0);
  await act(async () => h.resumeRefresh());
  await saveEdits();
  assert.equal(h.commands.length, 1);
  assert.match(JSON.stringify(h.commands[0]), /Reset Edit/u);
});
