// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { ReviewDialog } from "../../../src/dashboard/surfaces/run-detail/review/review-dialog.js";
import { button, changeInput, editorWorld, saveEdits, stubEditorGlobals } from "../../support/helpers/dashboard/ocr-review-editor-world.js";

it("returns keyboard focus to the repaired heading when Discard changes leaves focus on Review records", () => discardInDialog(false));
it("keeps keyboard focus on the second record after leaving the Review records dialog root", () => discardInDialog(true));

function assertFocus(target: HTMLElement) {
  assert.ok(document.activeElement === target);
}

async function prepareRepair(world: ReturnType<typeof editorWorld>) {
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
  return { dialog, list, first, second, saved };
}

async function inReviewDialog(run: (world: ReturnType<typeof editorWorld>) => Promise<void>, unknownOnce = false) {
  stubEditorGlobals();
  vi.useFakeTimers();
  const world = editorWorld(unknownOnce, true, undefined, true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ReviewDialog, {
      open: true, onOpenChange: () => assert.fail("Review closed"), subject: "Emergency Contact", children: createElement(world.Harness),
    })));
    await run(world);
  } finally {
    await act(async () => root.unmount());
    await vi.advanceTimersByTimeAsync(0);
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

async function discardInDialog(moveFocus: boolean) {
  await inReviewDialog(async world => {
    const { dialog, list, first, second, saved } = await prepareRepair(world);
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
  });
}

it("undoes footer Discard from the last record heading and keeps focus on Close when the operator moves there", () => footerDiscard("early"));
it("undoes Discard from the last heading after the disabled button survives the frame", () => footerDiscard("held"));
it("keeps Close focused through the frame and the delayed Discard reply", () => footerDiscard("close"));
it("undoes only the second Discard when refresh removes the field reached after the first frame", () => footerDiscard("field"));
it("returns to the first heading when Include loses focus while disabled", () => footerDiscard("include"));

it("recovers Undo from the returning record 2 blocker unless focus moves on to Close", async () => {
  await footerDiscard("blocker");
  await footerDiscard("blocker-close");
});
it("undoes only record 2 after Tab from disabled Employee ID reaches the returning blocker", () => footerDiscard("field-blocker"));

it.each(["immediate", "deferred"] as const)("keeps heading 2 through the record 1 warning and restores both records after %s Discard", order => footerDiscard(order));
it("returns to heading 1 after group Discard removes the returning record 1 warning unless focus moves on to Close", async () => {
  await footerDiscard("warning");
  await footerDiscard("warning-close");
});
it.each(["employee", "silent-employee"] as const)("returns to heading 1 when group Discard enables then removes the focused Employee ID (%s)", order => footerDiscard(order));

type DiscardOrder = "early" | "held" | "close" | "field" | "include" | "blocker" | "blocker-close" | "field-blocker";
const GROUP_ORDERS = ["immediate", "deferred", "warning", "warning-close", "employee", "silent-employee"] as const;
type GroupOrder = typeof GROUP_ORDERS[number];

async function toggleInclude(checkbox: HTMLButtonElement) {
  checkbox.focus();
  assertFocus(checkbox);
  await act(async () => {
    assert.ok(checkbox.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })));
    flushSync(() => checkbox.click());
    assert.ok(checkbox.isConnected && checkbox.disabled);
    checkbox.blur();
  });
}

function tabTo(target: HTMLElement, wrap = false) {
  const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  const unhandled = document.activeElement?.dispatchEvent(tab);
  if (!wrap) assert.ok(unhandled);
  if (unhandled) target.focus();
  assertFocus(target);
}

function visitBlocker(order: DiscardOrder, ui: Awaited<ReturnType<typeof excludeFirst>>) {
  const { dialog, close } = ui;
  const blocker = order === "blocker" || order === "blocker-close" || order === "field-blocker"
    ? button(dialog, "Record 2 needs review") : undefined;
  if (blocker) {
    assert.ok(!ui.list.contains(blocker));
    assert.ok(button(dialog, "Discard").disabled && button(dialog, "Approve records").disabled);
    tabTo(blocker);
    if (order === "blocker-close") tabTo(close, true);
  }
  return blocker;
}

async function settleDiscard(world: ReturnType<typeof editorWorld>, release: () => void, order: DiscardOrder, ui: Awaited<ReturnType<typeof excludeFirst>>) {
  const second = order === "field" || order === "field-blocker" ? ui.second : undefined;
  const employee = second?.querySelector<HTMLInputElement>('input[name="employee.employeeId"]');
  if (second) {
    assert.ok(employee && !employee.disabled);
    tabTo(employee);
  }
  const expected = document.activeElement;
  assert.ok(expected instanceof HTMLElement);
  await act(async () => release());
  if (second) {
    assert.ok(employee?.isConnected && employee.disabled);
    employee.blur();
    assertFocus(document.body);
  } else assertFocus(expected);
  const blocker = visitBlocker(order, ui);
  await act(async () => world.resumeRefresh());
  await saveEdits();
  if (second) assert.ok(!employee?.isConnected);
  if (blocker) assert.ok(!blocker.isConnected);
}

function assertInclude(world: ReturnType<typeof editorWorld>, first: HTMLElement) {
  const heading = first.querySelector<HTMLElement>("[data-ocr-review-heading]");
  assert.ok(heading);
  assertFocus(heading);
  assert.deepEqual(world.page().ocr?.revision.records.map(record => record.discarded), [true, false]);
  assert.equal(world.commands.length, 1);
  const [request] = world.commands;
  assert.ok(request.family === "ocr-review" && request.type === "discard-ocr-record");
  assert.equal(request.payload.recordId, first.dataset.reviewRecordId);
}

async function undoAtFocus() {
  const undo = new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { document.activeElement?.dispatchEvent(undo); });
  return undo;
}

async function undoFromFocus(world: ReturnType<typeof editorWorld>, close: HTMLButtonElement, list: HTMLElement, onClose: boolean) {
  const undo = await undoAtFocus();
  if (onClose) {
    assert.ok(!undo.defaultPrevented);
    await saveEdits();
    assertFocus(close);
    assert.equal(list.scrollTop, 137);
    assert.deepEqual(world.page().ocr?.revision.records.map(record => record.discarded), [true, true]);
  } else {
    assert.ok(undo.defaultPrevented);
    close.focus();
    assertFocus(close);
    await saveEdits();
    assertFocus(close);
    assert.equal(list.scrollTop, 137);
    assert.deepEqual(world.page().ocr?.revision.records.map(record => record.discarded), [true, false]);
  }
}

function dialogCards() {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  const list = dialog?.querySelector<HTMLElement>('[aria-label="Record review cards"]');
  const close = dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
  assert.ok(dialog && list && close);
  const [first, second] = list.querySelectorAll<HTMLElement>("[data-review-record-id]");
  return { dialog, list, close, first, second };
}

async function excludeFirst(withKeyboard: boolean) {
  const ui = dialogCards();
  const { first, second } = ui;
  const checkbox = first.querySelector<HTMLButtonElement>('[role="checkbox"]');
  const field = second.querySelector<HTMLInputElement>('input[name="contact.name"]');
  assert.ok(checkbox && field);
  if (withKeyboard) await toggleInclude(checkbox);
  else await act(async () => checkbox.click());
  await saveEdits();
  await act(async () => { vi.advanceTimersToNextFrame(); });
  return { ...ui, field };
}

function recordCommands(world: ReturnType<typeof editorWorld>) {
  return world.commands.map(request => {
    assert.ok(request.family === "ocr-review" && request.type !== "add-ocr-record");
    return [request.type, request.payload.recordId];
  });
}

async function enterDiscard(discard: HTMLButtonElement, blocker: HTMLButtonElement, blur: boolean) {
  await act(async () => {
    assert.ok(discard.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    flushSync(() => discard.click());
    assert.ok(!blocker.isConnected);
    if (blur) {
      assert.ok(discard.isConnected && discard.disabled);
      discard.blur();
    }
  });
}

async function loseFocusDuringGroup(world: ReturnType<typeof editorWorld>, release: () => void, order: GroupOrder) {
  const { dialog, close, first } = dialogCards();
  const employee = first.querySelector<HTMLInputElement>('input[name="employee.employeeId"]');
  assert.ok(employee);
  const onField = order === "employee" || order === "silent-employee";
  if (onField) tabTo(employee);
  await act(async () => release());
  const warning = button(dialog, "Record 1 needs review");
  assert.equal(employee.disabled, true);
  if (order === "silent-employee") window.addEventListener("focusout", event => event.stopImmediatePropagation(), { capture: true, once: true });
  if (onField) employee.blur();
  else tabTo(warning);
  const releaseSecond = world.holdReplies();
  await act(async () => world.resumeRefresh());
  world.pauseRefresh();
  await saveEdits();
  assert.equal(world.commands.length, 3);
  assert.ok(!warning.isConnected && employee.isConnected && button(dialog, "Discard").disabled);
  assert.equal(employee.disabled, false);
  assertFocus(dialog);
  if (order === "warning-close") tabTo(close);
  await act(async () => releaseSecond());
}

async function discardPastWarning(world: ReturnType<typeof editorWorld>, order: GroupOrder) {
  const { dialog, first, second, close } = dialogCards();
  const one = first.dataset.reviewRecordId;
  const two = second.dataset.reviewRecordId;
  assert.ok(one && two && one !== two);
  await act(async () => changeInput(second, "employee.employeeId", "10800000"));
  await saveEdits();
  const country = second.querySelector<HTMLInputElement>('input[name="contactAddress.fields.country"]');
  assert.ok(country);
  country.focus();
  assertFocus(country);
  assert.equal(dialog.querySelectorAll('[aria-label="Blocking records"] button').length, 1);
  const blocker = button(dialog, "Record 1 needs review");
  tabTo(blocker);
  const discard = button(dialog, "Discard");
  tabTo(discard);
  const release = order === "immediate" ? undefined : world.holdReplies();
  if (release) world.pauseRefresh();
  await enterDiscard(discard, blocker, true);
  await saveEdits();
  const heading = second.querySelector<HTMLElement>("[data-ocr-review-heading]");
  assert.ok(heading);
  assertFocus(heading);
  if (release) {
    if (order === "deferred") await act(async () => release());
    else await loseFocusDuringGroup(world, release, order);
    await act(async () => world.resumeRefresh());
  }
  await saveEdits();
  await saveEdits();
  assert.ok(!discard.isConnected);
  const onClose = order === "warning-close";
  const landing = order === "immediate" || order === "deferred" ? heading : first.querySelector<HTMLElement>("[data-ocr-review-heading]");
  assert.ok(landing);
  assertFocus(onClose ? close : landing);
  const undo = await undoAtFocus();
  assert.equal(undo.defaultPrevented, !onClose);
  close.focus();
  assertFocus(close);
  await saveEdits();
  await saveEdits();
  assertFocus(close);
  assert.deepEqual(world.page().ocr?.revision.records.map(record => record.discarded), [onClose, onClose]);
  assert.deepEqual(recordCommands(world), [
    ["correct-ocr-record", two], ["discard-ocr-record", one], ["discard-ocr-record", two],
    ...(onClose ? [] : [["restore-ocr-record", one], ["restore-ocr-record", two]]),
  ]);
}

const isGroup = (order: DiscardOrder | GroupOrder): order is GroupOrder => GROUP_ORDERS.some(candidate => candidate === order);

async function footerDiscard(order: DiscardOrder | GroupOrder) {
  await inReviewDialog(async world => {
    await saveEdits();
    if (isGroup(order)) await discardPastWarning(world, order);
    else await discardSecond(world, order);
  });
}

async function discardSecond(world: ReturnType<typeof editorWorld>, order: DiscardOrder) {
  const ui = await excludeFirst(order === "include");
  const { dialog, list, close, first, second, field } = ui;
  if (order === "include") return assertInclude(world, first);
  list.scrollTop = 137;
  field.focus();
  assertFocus(field);
  const discard = button(dialog, "Discard");
  const blocker = button(dialog, "Record 2 needs review");
  assert.equal(button(dialog, "Approve records").disabled, true);
  assert.deepEqual(world.page().ocr?.revision.records.map(record => record.discarded), [true, false]);
  const release = order === "early" ? undefined : world.holdReplies();
  if (release) world.pauseRefresh();
  discard.focus();
  assertFocus(discard);
  await enterDiscard(discard, blocker, Boolean(release));
  await act(async () => { await vi.advanceTimersByTimeAsync(5); });
  assert.equal(discard.isConnected, Boolean(release));
  assertFocus(dialog);
  assert.deepEqual(world.page().ocr?.revision.records.map(record => record.discarded), [true, true]);
  const heading = second.querySelector<HTMLElement>("[data-ocr-review-heading]");
  assert.ok(heading);
  if (order === "close") close.focus();
  const expected = order === "close" ? close : heading;
  await act(async () => { vi.advanceTimersToNextFrame(); });
  assertFocus(expected);
  const onClose = order === "close" || order === "blocker-close";
  if (release) {
    assert.ok(discard.isConnected && discard.disabled);
    assert.equal(list.scrollTop, 137);
    await settleDiscard(world, release, order, ui);
    assert.ok(!discard.isConnected);
    assertFocus(onClose ? close : heading);
  }
  assert.equal(list.scrollTop, 137);
  await undoFromFocus(world, close, list, onClose);
  assert.deepEqual(recordCommands(world), [
    ["discard-ocr-record", first.dataset.reviewRecordId],
    ["discard-ocr-record", second.dataset.reviewRecordId],
    ...(onClose ? [] : [["restore-ocr-record", second.dataset.reviewRecordId]]),
  ]);
}

it.each([
  { view: "the record list", fullscreen: false, landing: "Record review cards" },
  { view: "full screen", fullscreen: true, landing: "Exit full screen" },
])("keeps keyboard focus in $view when Check result settles and leaves the notice", async ({ fullscreen, landing }) => {
  await inReviewDialog(async world => {
    await saveEdits();
    const { dialog, first } = dialogCards();
    await act(async () => changeInput(first, "contact.name", "Retained Edit"));
    await saveEdits();
    if (fullscreen) await act(async () => first.querySelector<HTMLButtonElement>('button[aria-label="Full screen"]')?.click());
    await saveEdits();
    const check = button(dialog, "Check result");
    check.focus();
    assertFocus(check);
    await act(async () => check.click());
    await saveEdits();
    assert.ok(!check.isConnected);
    const target = dialog.querySelector<HTMLElement>(`[aria-label="${landing}"]`);
    assert.ok(target);
    assertFocus(target);
    assert.equal(world.commands.length, 1);
  }, true);
});
