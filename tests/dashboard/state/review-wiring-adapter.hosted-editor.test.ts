// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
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

it("edits a hosted review as its OCR run and keeps one retained editor across the batch and the OCR row", async () => {
  const h = editorWorld(true, true, { parent: parentRow(40), lag: 0 }), host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "Batch Edit"));
  await saveEdits();
  const request = h.commands[0]; assert.ok(request.family === "ocr-review");
  assert.equal(request.target.runId, SOURCE_RUN_ID);
  assert.ok(button(host, "Check result"));
  h.showParent(false);
  await act(async () => root?.render(createElement(h.Harness)));
  await saveEdits();
  assert.ok(button(host, "Check result"));
  const second = host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]; assert.ok(second);
  assert.equal(second.disabled, true);
  await act(async () => second.click());
  await saveEdits();
  assert.equal(h.commands.length, 1);
  await act(async () => button(host, "Check result").click());
  await saveEdits();
  assert.equal(h.commands.length, 1);
  h.showParent(true);
  await act(async () => root?.render(createElement(h.Harness)));
  await saveEdits();
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
  assert.equal(host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]?.disabled, false);
});

it("settles a pending batch save on the remounted OCR row that already advanced without reopening the day", async () => {
  const h = editorWorld(false, true, { parent: parentRow(40), lag: 0 }); let host = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => changeInput(host, "contact.name", "Batch Edit"));
  await saveEdits();
  assert.equal(h.commands.length, 1);
  await act(async () => root?.unmount()); root = undefined; host.remove();
  h.showParent(false);
  host = await mountEditor(h);
  await act(async () => h.resumeRefresh());
  await act(async () => release());
  await saveEdits();
  await act(async () => { await vi.advanceTimersByTimeAsync(ROW_REVISION_WAIT_MS * 2); });
  assert.equal(h.dayRefreshes(), 0);
  assert.equal(h.commands.length, 1);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Batch Edit");
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
});

it("reopens the day once when a batch save confirms and the remounted OCR row never advances", async () => {
  const h = editorWorld(false, true, { parent: parentRow(40), lag: 0 }); let host = await mountEditor(h);
  h.pauseRefresh();
  await act(async () => changeInput(host, "contact.name", "Batch Edit"));
  await saveEdits();
  assert.equal(h.commands.length, 1);
  await act(async () => root?.unmount()); root = undefined; host.remove();
  h.showParent(false);
  host = await mountEditor(h);
  assert.equal(h.dayRefreshes(), 0);
  await act(async () => { await vi.advanceTimersByTimeAsync(ROW_REVISION_WAIT_MS * 2); });
  assert.equal(h.dayRefreshes(), 1);
  assert.equal(h.commands.length, 1);
});

it("keeps a confirmed batch save's row refresh owed while Records is closed and pays it once on reopen", async () => {
  const h = editorWorld(false, true, { parent: parentRow(40), lag: 0 }); let host = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => changeInput(host, "contact.name", "Batch Edit"));
  await saveEdits();
  await act(async () => root?.unmount()); root = undefined; host.remove();
  await act(async () => release());
  await act(async () => { await vi.advanceTimersByTimeAsync(ROW_REVISION_WAIT_MS * 2); });
  assert.equal(h.dayRefreshes(), 0);
  host = await mountEditor(h);
  await act(async () => { await vi.advanceTimersByTimeAsync(ROW_REVISION_WAIT_MS * 2); });
  assert.equal(h.dayRefreshes(), 1);
  assert.equal(h.commands.length, 1);
});
