// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { it, onTestFinished, vi } from "vitest";
import { DateInput } from "../../../../src/dashboard/ds/primitives/primitives-date.js";
import type { DateText } from "../../../../src/dashboard/ds/primitives/primitives-date-model.js";
import { typeDateKeys } from "../../../support/helpers/dashboard/date-keys.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

type DatePart = "month" | "day" | "year";

function controlledDate(start: string, text: DateText = {}) {
  const published: string[] = [];
  const finished: string[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function Field() {
    const [value, setValue] = useState(start);
    const publish = (next: string) => {
      published.push(next);
      setValue(next);
    };
    return createElement(DateInput, { name: "effective", label: "Effective date", value, onChange: publish, text: { ...text, onCommit: next => finished.push(next) } });
  }
  act(() => {
    root.render(createElement(Field));
  });
  onTestFinished(() => {
    act(() => {
      root.unmount();
    });
    document.body.replaceChildren();
  });
  const part = (type: DatePart) => {
    const found = host.querySelector<HTMLElement>(`[role="spinbutton"][data-type="${type}"]`);
    assert.ok(found, `no ${type} part was drawn`);
    return found;
  };
  const openCalendar = () => act(() => {
    host.querySelector<HTMLElement>('button[aria-label="Choose effective date"]')?.click();
  });
  return { published, finished, part, openCalendar, value: () => host.querySelector<HTMLInputElement>('input[name="effective"]')?.value };
}

it("reports a finished date on Enter, on leaving the field and on a picked day, never while it changes", async () => {
  const date = controlledDate("2026-10-19");
  await typeDateKeys(date.part("day"), ["ArrowUp"], false);
  assert.deepEqual([date.published, date.finished], [["2026-10-20"], []]);
  await typeDateKeys(date.part("day"), ["Enter"], false);
  assert.deepEqual(date.finished, ["2026-10-20"]);
  await typeDateKeys(date.part("day"), []);
  date.openCalendar();
  act(() => {
    document.querySelector<HTMLElement>('[role="button"][aria-label*="October 21, 2026"]')?.click();
  });
  assert.deepEqual(date.finished, ["2026-10-20", "2026-10-20", "2026-10-21"]);
});

it("does not finish a typed date or put back the old one when the field's own calendar opens", async () => {
  const date = controlledDate("2026-10-19");
  await typeDateKeys(date.part("day"), ["2", "0"], false);
  date.openCalendar();
  assert.ok(document.querySelector('[role="grid"]') !== null, "the calendar did not open");
  assert.deepEqual([date.finished, date.value()], [[], "2026-10-20"]);
  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await typeDateKeys(date.part("day"), []);
  assert.deepEqual([date.finished, date.value()], [["2026-10-20"], "2026-10-20"]);
});

it.each([
  { start: "2026-11-10", part: "day", keys: ["3", "1"], last: "2026-11-30", way: "leaving" },
  { start: "2026-11-10", part: "day", keys: ["3", "1", "Enter"], last: "2026-11-30", way: "Enter" },
  { start: "2026-02-10", part: "day", keys: ["2", "9"], last: "2026-02-28", way: "leaving" },
  { start: "2026-02-10", part: "day", keys: ["2", "9", "Enter"], last: "2026-02-28", way: "Enter" },
  { start: "2026-12-31", part: "month", keys: ["1", "1"], last: "2026-11-30", way: "leaving" },
  { start: "2026-12-31", part: "month", keys: ["1", "1", "Enter"], last: "2026-11-30", way: "Enter" },
] as const)("finishes $start with $part $keys once as $last on $way", async ({ start, part, keys, last, way }) => {
  const date = controlledDate(start);
  await typeDateKeys(date.part(part), keys, way === "leaving");
  assert.deepEqual([date.finished, date.value()], [[last], last]);
});

it.each([
  { field: "the approval date", text: {}, start: "2026-10-19", short: "26-10-19" },
  { field: "the settings date", text: { valueFormat: "us" }, start: "10/19/2026", short: "10/19/26" },
] as const)("takes a full year typed again in $field after a short year was left", async ({ text, start, short }) => {
  const date = controlledDate(start, text);
  await typeDateKeys(date.part("year"), ["2", "6"]);
  assert.deepEqual([date.published, date.finished], [[short], [short]]);
  await typeDateKeys(date.part("year"), ["2", "0", "2", "6"]);
  assert.deepEqual([date.published.at(-1), date.finished.at(-1)], [start, start]);
});

it("keeps a half-cleared date and finishes nothing while the window is not focused", async () => {
  const date = controlledDate("2026-10-19");
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  onTestFinished(() => focused.mockRestore());
  await typeDateKeys(date.part("day"), ["Backspace", "Backspace"]);
  const empty = (["month", "day", "year"] as const).map(type => date.part(type).getAttribute("data-placeholder") === "true");
  assert.deepEqual([date.finished, empty], [[], [false, true, false]]);
  focused.mockReturnValue(true);
  await typeDateKeys(date.part("day"), []);
  assert.deepEqual(date.finished, [""]);
});

it("publishes an empty value once when a date is left with an empty part", async () => {
  const date = controlledDate("2026-10-19");
  await typeDateKeys(date.part("day"), ["Backspace", "Backspace"], false);
  assert.equal(date.published.at(-1), "2026-10-01");
  await typeDateKeys(date.part("day"), []);
  await typeDateKeys(date.part("day"), []);
  assert.deepEqual([date.published, date.finished], [["2026-10-01", ""], ["", ""]]);
});

it("publishes nothing when a field that cannot show its value is left untouched", async () => {
  const date = controlledDate("10/19/26", { valueFormat: "us" });
  await typeDateKeys(date.part("day"), []);
  assert.deepEqual(date.published, []);
});

it("fills and publishes the day just cleared when it is picked in the calendar", async () => {
  const date = controlledDate("2026-10-05");
  await typeDateKeys(date.part("day"), ["Backspace"], false);
  assert.equal(date.part("day").getAttribute("data-placeholder"), "true");
  date.openCalendar();
  act(() => {
    document.querySelector<HTMLElement>('[role="button"][aria-label*="October 5, 2026"]')?.click();
  });
  assert.equal(date.part("day").textContent, "05");
  assert.deepEqual([date.published, date.finished], [["2026-10-05"], ["2026-10-05"]]);
});

it("shows the kept date again when a field that keeps its date is left with an empty part", async () => {
  let kept = 0;
  const date = controlledDate("2026-10-05", { onLeftEmpty: () => { kept += 1; } });
  await typeDateKeys(date.part("day"), ["Backspace"]);
  assert.deepEqual([date.published, kept, date.part("day").textContent, date.value()], [[], 1, "05", "2026-10-05"]);
});
