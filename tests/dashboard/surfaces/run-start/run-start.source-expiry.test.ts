// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, startTransition } from "react";
import { afterEach, it, vi } from "vitest";
import { h, settleAll } from "./run-start.dialog-plan.js";
import { previous, scopedPdf, source } from "./run-start.scoped-pdf.js";

afterEach(async () => {
  await h.cleanup();
  vi.restoreAllMocks();
});

function retryButton() {
  return h.buttons().find(button => h.buttonName(button) === "Retry");
}

async function retry() {
  const button = retryButton();
  assert.ok(button);
  await act(async () => button.click());
  await settleAll();
}

it.each(["ready", "expired"])("retires the %s rerun when both actor and binding change until a new open", async phase => {
  const view = scopedPdf(phase === "expired");
  const actorId = "other-operator";
  try {
    await act(async () => view.render(0));
    if (phase === "ready") {
      await act(async () => view.pending.resolve({ state: "available", snapshot: previous }));
      await settleAll();
      assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].snapshot, previous);
      assert.equal(view.preview.mock.calls.at(-1)?.[0].draft.browserMode, "headless");
    } else {
      await act(async () => view.render(1));
      assert.ok(retryButton());
    }
    await act(async () => view.render(2, { actorId }));
    await act(async () => view.render(2, { actorId, refresh: true, swap: true }));
    if (phase === "expired") await act(async () => view.pending.resolve({ state: "refused", code: "sample-run" }));
    await settleAll();
    assert.equal(retryButton() === undefined, true);
    assert.equal(document.body.textContent?.includes(source.label), false);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].snapshot, null);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].pdfInput.draft, null);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].draft.browserMode, "headed");
    await act(async () => view.render(0));
    assert.equal(retryButton() === undefined, true);
    assert.deepEqual([view.read.mock.calls.length, view.currentRead.mock.calls.length], [1, 0]);
    assert.equal(view.restore.mock.calls.length, phase === "ready" ? 1 : 0);
    view.expectIdle();
    await act(async () => view.render(2, { actorId, open: false, swap: true }));
    await act(async () => view.render(2, { actorId, oneClick: false, swap: true }));
    await settleAll();
    assert.equal(view.currentRead.mock.calls.length, 1);
    assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].snapshot, previous);
    assert.ok(document.querySelector(".launch-dialog"));
    view.expectIdle();
  } finally { act(view.unmount); }
});

it.each([true, false])("keeps a failed attended Retry latched through catalog and service refresh with oneClick %s", async oneClick => {
  const view = scopedPdf(oneClick);
  try {
    await act(async () => view.render(0));
    const key = oneClick ? 1 : 0;
    if (oneClick) await act(async () => view.render(key));
    else await act(async () => view.pending.reject(new Error("initial failure")));
    view.read.mockRejectedValueOnce(new Error("read failed"));
    await retry();
    assert.match(document.body.textContent ?? "", /Could not load the earlier run/u);
    await act(async () => view.render(key, { refresh: true }));
    assert.equal(view.read.mock.calls.length, 2);
    await act(async () => view.render(key, { swap: true, refresh: true }));
    if (oneClick) await act(async () => view.pending.resolve({ state: "available", snapshot: previous }));
    await settleAll();
    assert.equal(view.currentRead.mock.calls.length, 0);
    assert.equal(view.restore.mock.calls.length, 0);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].snapshot, null);
    view.expectIdle();
    await retry();
    assert.equal(view.currentRead.mock.calls.length, 1);
    assert.equal(view.restore.mock.calls.length, 1);
    assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].snapshot, previous);
    view.expectIdle();
  } finally { act(view.unmount); }
});

it("keeps one-click expiry through an abandoned close and catalog refresh", async () => {
  const view = scopedPdf(true);
  try {
    await act(async () => view.render(0));
    await act(async () => view.render(1));
    assert.ok(retryButton());
    await act(async () => startTransition(() => view.render(1, { open: false, hide: true })));
    assert.ok(view.suspended.mock.calls.length > 0);
    assert.doesNotMatch(document.body.textContent ?? "", /Launch hidden/u);
    await act(async () => view.render(1, { refresh: true }));
    await act(async () => view.pending.resolve({ state: "available", snapshot: previous }));
    await settleAll();
    assert.equal(view.read.mock.calls.length, 1);
    assert.equal(view.restore.mock.calls.length, 0);
    assert.ok(retryButton());
    view.expectIdle();
    await retry();
    assert.equal(view.read.mock.calls.length, 2);
    assert.equal(view.restore.mock.calls.length, 1);
    view.expectIdle();
  } finally { act(view.unmount); }
});
