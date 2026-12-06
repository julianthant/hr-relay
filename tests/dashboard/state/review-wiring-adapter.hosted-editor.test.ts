// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { ROW_REVISION_WAIT_MS } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { SOURCE_RUN_ID } from "../../support/fixtures/ocr/source-pages.js";
import { changeInput, editorWorld, mountEditorHost, parentRow, saveEdits, stubEditorGlobals } from "../../support/helpers/dashboard/ocr-review-editor-world.js";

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

it.each(LIFECYCLE)("keeps one OCR command lifecycle for a $host editor that is $editor when the reply is $reply", async ({ host, editor, reply }) => {
  const h = editorWorld(reply === "lost", true, { parent: parentRow(40), lag: 0 });
  h.showParent(host === "batch");
  let shown = await mountEditor(h);
  const release = h.holdReplies();
  h.pauseRefresh();
  await act(async () => changeInput(shown, "contact.name", "Lifecycle Edit"));
  await saveEdits();
  if (editor !== "mounted") await closeEditor(shown);
  if (editor === "remounted") {
    h.showParent(host !== "batch");
    shown = await mountEditor(h);
  }
  if (reply === "after-advance") await act(async () => h.resumeRefresh());
  await act(async () => release());
  await saveEdits();
  await passDeadline();
  if (editor === "unmounted") {
    shown = await mountEditor(h);
    await passDeadline();
  }
  assert.deepEqual(h.commands.map(request => request.family === "ocr-review" ? request.target.runId : request.family), [SOURCE_RUN_ID]);
  assert.equal(h.dayRefreshes(), reply === "before-advance" ? 1 : 0);
  assert.equal([...shown.querySelectorAll("button")].some(candidate => candidate.textContent === "Check result"), reply === "lost");
  assert.equal(shown.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]?.disabled, reply !== "after-advance");
});
