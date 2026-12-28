// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { ReviewDialog } from "../../../src/dashboard/surfaces/run-detail/review/review-dialog.js";
import { button, changeInput, editorWorld, saveEdits, stubEditorGlobals } from "../../support/helpers/dashboard/ocr-review-editor-world.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("returns keyboard focus to the repaired heading when Discard changes leaves focus on Review records", () => discardInDialog(false));
it("keeps keyboard focus on the second record after leaving the Review records dialog root", () => discardInDialog(true));

function assertFocus(target: HTMLElement) {
  assert.ok(document.activeElement === target);
}

async function discardInDialog(moveFocus: boolean) {
  stubEditorGlobals();
  vi.useFakeTimers();
  const world = editorWorld(false, true, undefined, true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ReviewDialog, {
      open: true, onOpenChange: () => assert.fail("Review closed"), subject: "Emergency Contact", children: createElement(world.Harness),
    })));
    await act(async () => world.externalChange({ "contact.address1": "2 Example Street" }));
    await saveEdits();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    const list = dialog?.querySelector<HTMLElement>('[aria-label="Record review cards"]');
    assert.ok(dialog && list);
    const [first, second] = list.querySelectorAll<HTMLElement>("[data-review-record-id]");
    const saved = world.page().ocr?.revision.records[0];
    assert.ok(first && second && saved);
    await act(async () => changeInput(first, "contactAddress.fields.address1", "2 Example Street"));
    await saveEdits();
    assert.match(dialog.textContent ?? "", /Select the contact address mode/u);
    assert.equal(button(dialog, "Approve records").disabled, true);
    await act(async () => changeInput(second, "contact.name", "Updated Fixture Contact"));
    await saveEdits();
    assert.equal(world.commands.length, 0);

    const discard = button(dialog, "Discard changes");
    list.scrollTop = 137;
    discard.focus();
    assertFocus(discard);
    await act(async () => {
      if (discard.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))) discard.click();
    });
    assert.ok(!discard.isConnected);
    assertFocus(dialog);
    const field = second.querySelector<HTMLInputElement>('input[name="contact.name"]');
    const heading = first.querySelector<HTMLElement>("[data-ocr-review-heading]");
    assert.ok(field && !field.disabled && heading);
    if (moveFocus) {
      assert.ok(dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
      field.focus();
      assertFocus(field);
    }
    const expected = moveFocus ? field : heading;
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    assertFocus(expected);
    assert.equal(list.scrollTop, 137);
    assert.equal(world.commands.length, 0);
    await saveEdits();
    assertFocus(expected);
    assert.equal(list.scrollTop, 137);
    assert.equal(world.commands.length, 1);
    const [request] = world.commands;
    assert.ok(request.family === "ocr-review" && request.type === "correct-ocr-record");
    const [unchanged, updated] = world.page().ocr?.revision.records ?? [];
    assert.deepEqual(unchanged, saved);
    assert.equal(request.payload.recordId, updated.recordId);
    const name = updated.fields.answers.find(answer => answer.path === "contact.name");
    assert.ok(name?.state === "read" && name.raw === "Updated Fixture Contact");
    assert.equal(field.value, "Updated Fixture Contact");
    assert.equal(first.querySelector<HTMLButtonElement>('[role="checkbox"]')?.disabled, false);
  } finally {
    await act(async () => root.unmount());
    await vi.advanceTimersByTimeAsync(0);
    host.remove();
  }
}

it("undoes footer Discard from the last record heading and keeps focus on Close when the operator moves there", async () => {
  stubEditorGlobals();
  vi.useFakeTimers();
  const world = editorWorld(false, true, undefined, true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ReviewDialog, {
      open: true, onOpenChange: () => assert.fail("Review closed"), subject: "Emergency Contact", children: createElement(world.Harness),
    })));
    await saveEdits();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    const list = dialog?.querySelector<HTMLElement>('[aria-label="Record review cards"]');
    const close = dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    assert.ok(dialog && list && close);
    const [first, second] = list.querySelectorAll<HTMLElement>("[data-review-record-id]");
    const checkbox = first.querySelector<HTMLButtonElement>('[role="checkbox"]');
    const field = second.querySelector<HTMLInputElement>('input[name="contact.name"]');
    assert.ok(checkbox && field);
    await act(async () => checkbox.click());
    await saveEdits();
    await act(async () => { vi.advanceTimersToNextFrame(); });
    list.scrollTop = 137;
    field.focus();
    assertFocus(field);
    const discard = button(dialog, "Discard");
    discard.focus();
    assertFocus(discard);
    await act(async () => {
      if (discard.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))) discard.click();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(5); });
    assert.ok(!discard.isConnected);
    assertFocus(dialog);
    assert.deepEqual(world.page().ocr?.revision.records.map(record => record.discarded), [true, true]);
    await act(async () => { vi.advanceTimersToNextFrame(); });
    const heading = second.querySelector<HTMLElement>("[data-ocr-review-heading]");
    assert.ok(heading);
    assertFocus(heading);
    assert.equal(list.scrollTop, 137);
    const undo = new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => { document.activeElement?.dispatchEvent(undo); });
    assert.ok(undo.defaultPrevented);
    close.focus();
    assertFocus(close);
    await saveEdits();
    assertFocus(close);
    assert.equal(list.scrollTop, 137);
    assert.deepEqual(world.page().ocr?.revision.records.map(record => record.discarded), [true, false]);
    assert.deepEqual(world.commands.map(request => {
      assert.ok(request.family === "ocr-review" && request.type !== "add-ocr-record");
      return [request.type, request.payload.recordId];
    }), [
      ["discard-ocr-record", first.dataset.reviewRecordId],
      ["discard-ocr-record", second.dataset.reviewRecordId],
      ["restore-ocr-record", second.dataset.reviewRecordId],
    ]);
  } finally {
    await act(async () => root.unmount());
    await vi.advanceTimersByTimeAsync(0);
    host.remove();
  }
});
