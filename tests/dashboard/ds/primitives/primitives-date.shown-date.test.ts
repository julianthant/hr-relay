// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, onTestFinished } from "vitest";
import { DateInput } from "../../../../src/dashboard/ds/primitives/primitives-date.js";
import type { DateText } from "../../../../src/dashboard/ds/primitives/primitives-date-model.js";
import { typeDateKeys } from "../../../support/helpers/dashboard/date-keys.js";
import { pressMouse, settleFocus } from "../../../support/helpers/dashboard/mouse-press.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const FIELDS = [
  { field: "approval", text: {}, commits: false, iso: true },
  { field: "Settings job end date", text: { valueFormat: "us" }, commits: true, iso: false },
  { field: "Records start and end", text: {}, commits: true, iso: true },
] as const;
const EDITS = [
  { edit: "month cleared", shows: "mm/05/2026", keys: [["month", ["Backspace", "Backspace"]]], day: undefined },
  { edit: "day cleared", shows: "10/dd/2026", keys: [["day", ["Backspace"]]], day: undefined },
  { edit: "year cleared", shows: "10/05/yyyy", keys: [["year", ["Backspace", "Backspace", "Backspace", "Backspace"]]], day: undefined },
  { edit: "year 20", shows: "10/05/20", keys: [["year", ["2", "0"]]], day: undefined },
  { edit: "year 0020", shows: "10/05/20", keys: [["year", ["0", "0", "2", "0"]]], day: undefined },
  { edit: "year 0", shows: "10/05/0", keys: [["year", ["0"]]], day: undefined },
  { edit: "02/30", shows: "02/30/2026", keys: [["day", ["3", "0"]], ["month", ["2"]]], day: undefined },
  { edit: "11/31", shows: "11/31/2026", keys: [["day", ["3", "1"]], ["month", ["1", "1"]]], day: undefined },
  { edit: "a whole date pasted", shows: "10/05/2026", keys: [["day", ["11/09/2026"]]], day: "05" },
  { edit: "an arrow key", shows: "10/06/2026", keys: [["day", ["ArrowUp"]]], day: "06" },
  { edit: "day cleared and typed again", shows: "10/05/2026", keys: [["day", ["Backspace"]], ["day", ["0", "5"]]], day: "05" },
] as const;
const CASES = FIELDS.flatMap(field => EDITS.flatMap(edit => (["closed", "open"] as const).map(calendar => ({ ...field, ...edit, calendar }))));

function found(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  assert.ok(element, `no ${selector}`);
  return element;
}

const part = (type: string) => found(`[role="spinbutton"][data-type="${type}"]`);
const shown = () => ["month", "day", "year"].map(type => part(type).textContent).join("/");
const send = () => found("#send");
const written = (day: string, iso: boolean) => iso ? `2026-10-${day}` : `10/${day}/2026`;

async function openCalendar() {
  await act(async () => found('button[aria-label="Choose start date"]').click());
  await settleFocus();
}

async function sendingForm({ text, commits, iso }: { text: DateText; commits: boolean; iso: boolean }) {
  const sent: string[] = [];
  const finished: string[] = [];
  const outside = { set: (_date: string): void => undefined };
  const real = iso ? /^\d{4}-\d{2}-\d{2}$/u : /^\d{2}\/\d{2}\/\d{4}$/u;
  function Form() {
    const [value, setValue] = useState(written("05", iso));
    outside.set = setValue;
    const committed = commits ? { onCommit: (date: string) => finished.push(date) } : {};
    return createElement("main", null,
      createElement(DateInput, { label: "Start", value, onChange: setValue, text: { ...text, ...committed } }),
      createElement("button", { id: "send", type: "button", disabled: !real.test(value), onClick: () => sent.push(value) }, "Send"));
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(Form)));
  onTestFinished(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
  });
  return { sent, finished, setOutside: (date: string) => act(async () => outside.set(date)) };
}

describe("a date field gives exactly the date it shows, or none", () => {
  it.each(CASES)("$field with $edit and the calendar $calendar", async ({ text, commits, iso, shows, keys, day, calendar }) => {
    const { sent } = await sendingForm({ text, commits, iso });
    for (const [type, typed] of keys) await typeDateKeys(part(type), typed, false);
    assert.deepEqual([shown(), send().matches(":disabled")], [shows, day === undefined]);
    if (calendar === "open") await openCalendar();
    await pressMouse(send());
    assert.deepEqual(sent, day === undefined ? [] : [written(day, iso)]);
    await typeDateKeys(part("day"), []);
    assert.equal(/^\d{2}\/\d{2}\/\d{4}$/u.test(shown()), day !== undefined, "a whole date is shown only when it counts");
  });

  it.each(FIELDS)("$field sends the cleared day once it is picked again", async ({ text, commits, iso }) => {
    const { sent } = await sendingForm({ text, commits, iso });
    await typeDateKeys(part("day"), ["Backspace"], false);
    await openCalendar();
    await act(async () => found('[role="button"][aria-label*="October 5, 2026"]').click());
    await settleFocus();
    assert.equal(shown(), "10/05/2026");
    await pressMouse(send());
    assert.deepEqual(sent, [written("05", iso)]);
  });

  it.each(FIELDS)("$field forgets a typed day that was taken back from outside", async ({ text, commits, iso }) => {
    const { finished, setOutside } = await sendingForm({ text, commits, iso });
    await typeDateKeys(part("day"), ["ArrowUp"], false);
    await setOutside(written("05", iso));
    assert.equal(shown(), "10/05/2026");
    await typeDateKeys(part("day"), []);
    assert.deepEqual([shown(), finished], ["10/05/2026", commits ? [written("05", iso)] : []]);
  });

  it("passes text typed in the Run dialog or Edit Data on unchanged", async () => {
    const texts: string[] = [];
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(DateInput, { label: "Start", value: "10/05/2026", onChange: next => texts.push(next), text: { entry: true } })));
    onTestFinished(async () => {
      await act(async () => root.unmount());
      document.body.replaceChildren();
    });
    const input = document.querySelector<HTMLInputElement>('input[type="text"]') ?? assert.fail("no text field");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "02/30/2026");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await typeDateKeys(input, []);
    assert.deepEqual(texts, ["02/30/2026"]);
  });
});
