// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import type { RecordReviewProps } from "../../../../../src/dashboard/surfaces/run-detail/review/review-record-model.js";
import { RecordReview } from "../../../../../src/dashboard/surfaces/run-detail/review/review.js";
import { button, stubEditorGlobals } from "../../../../support/helpers/dashboard/ocr-review-editor-world.js";

const HEADING = "[data-ocr-review-heading]";
const CHECKBOX = '[role="checkbox"]';
const FIELD = 'input[name="contact.name"]';
let root: Root | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  stubEditorGlobals();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const view = (selectionHeld: boolean): RecordReviewProps => ({ runId: "synthetic-run", subject: "Synthetic document", readOnly: false, discarded: false,
  approval: { selectedCount: 2 }, cards: ["first", "second"].map(id => ({ name: `Example, ${id}`, pages: [], selectionHeld,
    record: { id, page: 1, kind: "emergency-contact", selected: true, warnings: [], fields: [{ key: "contact.name", label: "Full Name", value: "Example" }] } })) });

async function show(selectionHeld: boolean, focusId?: string) {
  await act(async () => root?.render(createElement(RecordReview, { ...view(selectionHeld), focusId })));
  await act(async () => vi.advanceTimersByTimeAsync(20));
}

async function mount(selectionHeld: boolean) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await show(selectionHeld);
  return (selector: string) => {
    const target = host.querySelector<HTMLElement>(`[data-review-record-id="second"] ${selector}`);
    assert.ok(target, selector);
    return target;
  };
}

it.each([
  { change: "starts", from: "heading", selector: HEADING, held: false },
  { change: "starts", from: "checkbox", selector: CHECKBOX, held: false },
  { change: "ends", from: "heading", selector: HEADING, held: true },
])("keeps focus on the record when a repair $change with focus on its $from", async ({ selector, held }) => {
  const second = await mount(held);
  await act(async () => second(selector).focus());
  assert.equal(document.activeElement === second(selector), true);
  await show(!held);
  assert.equal(document.activeElement === second(HEADING), true);
});

it.each([{ change: "starts", held: false }, { change: "ends", held: true }])("leaves focus in a field when a repair $change", async ({ held }) => {
  const second = await mount(held);
  await act(async () => second(FIELD).focus());
  await show(!held);
  assert.equal(document.activeElement === second(FIELD), true);
});

it("brings a requested record to the top of the list and leaves the list in place otherwise", async () => {
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(640);
  const second = await mount(false);
  const list = second(HEADING).closest<HTMLElement>('[aria-label="Record review cards"]');
  assert.ok(list);
  assert.equal(list.scrollTop, 0);
  await show(false, "second");
  assert.equal(document.activeElement === second(HEADING), true);
  assert.equal(list.scrollTop, 640);
});

it.each<{ problem?: string; unconfirmed?: string; approvalError?: string; expected: string; lands: string }>([
  { problem: "Needs review", expected: FIELD, lands: "the first field to check" },
  { problem: undefined, expected: HEADING, lands: "the name when no field has a problem" },
  { problem: "Illegible", expected: HEADING, lands: "the name when the only field problem does not block approval" },
  { problem: "Illegible", unconfirmed: "Several UCPath matches", expected: HEADING, lands: "the name above an unconfirmed identity, not an illegible field" },
  { problem: "Needs review", unconfirmed: "Several UCPath matches", expected: HEADING, lands: "the name above an unconfirmed identity, not a field to check" },
  { problem: "Illegible", approvalError: "Choose one contact address", expected: HEADING, lands: "the name above an address reason, not an illegible field" },
])("opens a blocked record from beside Approve at $lands", async ({ problem, unconfirmed, approvalError, expected }) => {
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(640);
  const second = await mount(false);
  const props = view(false);
  const blocked = props.cards.map(card => card.record.id === "first" ? card
    : { ...card, approvalError, record: { ...card.record, unconfirmed, blockers: ["Not looked up"], fields: card.record.fields.map(field => ({ ...field, problem })) } });
  await act(async () => root?.render(createElement(RecordReview, { ...props, cards: blocked, actions: { onApprove: () => {} } })));
  const open = document.querySelector<HTMLButtonElement>('[aria-label="Blocking records"] button');
  assert.equal(open?.textContent, "Record 2 needs review");
  await act(async () => open?.click());
  assert.equal(document.activeElement === second(expected), true);
  assert.equal(second(HEADING).closest<HTMLElement>('[aria-label="Record review cards"]')?.scrollTop, 640);
});

it.each([
  { input: "the mouse", event: "pointerdown", quiet: true },
  { input: "a key", event: "keydown", quiet: false },
])("shows the ring round a requested name only after a key, here after $input", async ({ event, quiet }) => {
  const second = await mount(false);
  document.dispatchEvent(new Event(event, { bubbles: true }));
  await show(false, "second");
  assert.equal(document.activeElement === second(HEADING), true);
  assert.equal(second(HEADING).hasAttribute("data-quiet-focus"), quiet);
});

it("returns focus to the record after a footer action and leaves the old name alone once the review is removed", async () => {
  const second = await mount(false);
  await act(async () => root?.render(createElement(RecordReview, { ...view(false), actions: { onDiscard: () => {} } })));
  const heading = second(HEADING);
  const discard = button(document.body, "Discard");
  await act(async () => heading.focus());
  await act(async () => discard.focus());
  document.dispatchEvent(new Event("pointerdown"));
  const focus = vi.spyOn(heading, "focus");
  await act(async () => discard.click());
  assert.equal(heading.isConnected, true);
  assert.equal(focus.mock.calls.length, 0);
  await act(async () => vi.advanceTimersByTimeAsync(20));
  assert.equal(focus.mock.calls.length, 1);
  assert.equal(heading.hasAttribute("data-quiet-focus"), true);
  assert.ok(document.activeElement === heading);
  await act(async () => discard.focus());
  assert.equal(heading.hasAttribute("data-quiet-focus"), false);
  const before = focus.mock.calls.length;
  await act(async () => discard.click());
  await act(async () => root?.unmount());
  root = undefined;
  assert.equal(heading.isConnected, false);
  assert.equal(focus.mock.calls.length - before, 0);
  await act(async () => vi.advanceTimersByTimeAsync(20));
  assert.equal(focus.mock.calls.length - before, 0);
  assert.equal(heading.hasAttribute("data-quiet-focus"), false);
  assert.ok(document.activeElement === document.body);
});

it("keeps the heading focused quietly after a pointer repair and visibly after a keyboard repair", async () => {
  const second = await mount(false);
  await act(async () => second(HEADING).focus());
  document.dispatchEvent(new Event("pointerdown"));
  await show(true);
  assert.ok(document.activeElement === second(HEADING));
  assert.equal(second(HEADING).dataset.quietFocus, "");
  second(HEADING).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await show(false);
  assert.ok(document.activeElement === second(HEADING));
  assert.equal(second(HEADING).hasAttribute("data-quiet-focus"), false);
});
