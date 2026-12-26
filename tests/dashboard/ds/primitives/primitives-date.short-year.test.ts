// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, it, onTestFinished, vi } from "vitest";
import { Button, DateInput, DateRangeInput } from "../../../../src/dashboard/ds/ui.js";
import { typeDateKeys } from "../../../support/helpers/dashboard/date-keys.js";
import { pressMouse, settleFocus } from "../../../support/helpers/dashboard/mouse-press.js";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
});

function found(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  assert.ok(element, `no ${selector}`);
  return element;
}

async function openedAfterTyping(part: "day" | "year", keys: readonly string[]): Promise<string[]> {
  const events: string[] = [];
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  function Form() {
    const [date, setDate] = useState("2026-10-05");
    const change = (next: string) => {
      events.push(`change ${next}`);
      setDate(next);
    };
    const submit = (event: { preventDefault: () => void }) => {
      event.preventDefault();
      events.push(`submit ${date}`);
    };
    return createElement("form", { onSubmit: submit },
      createElement(DateInput, { label: "Start", value: date, onChange: change, text: { onCommit: next => events.push(`finish ${next}`) } }),
      createElement(Button, { type: "submit" }, "Save"),
      createElement(Button, { type: "button", id: "read", onClick: () => events.push(`read ${date}`) }, "Read"),
      createElement("p", null, "Nothing to press"));
  }
  await act(async () => {
    root.render(createElement(Form));
  });
  onTestFinished(async () => {
    await act(async () => {
      root.unmount();
    });
    document.body.replaceChildren();
  });
  await typeDateKeys(found(`[role="spinbutton"][data-type="${part}"]`), keys, false);
  await act(async () => {
    found('button[aria-label="Choose start date"]').click();
  });
  await settleFocus();
  assert.ok(document.querySelector('[role="grid"]') !== null, "the calendar did not open");
  assert.deepEqual(events, ["change "]);
  return events;
}

it("gives the button pressed beside an open calendar the shown short year, published and finished once", async () => {
  const events = await openedAfterTyping("year", ["2", "0"]);
  await pressMouse(found("#read"));
  assert.deepEqual(events, ["change ", "change 20-10-05", "finish 20-10-05", "read 20-10-05"]);
  assert.ok(document.querySelector('[role="grid"]') === null, "the calendar stayed open");
  assert.equal(found('[role="spinbutton"][data-type="year"]').textContent, "20");
});

it("gives the button pressed beside an open calendar no date when a part is empty", async () => {
  const events = await openedAfterTyping("day", ["Backspace", "Backspace"]);
  await pressMouse(found("#read"));
  assert.deepEqual(events, ["change ", "finish ", "read "]);
});

it("submits nothing with one press on Save beside an open calendar after a short year", async () => {
  const events = await openedAfterTyping("year", ["2", "0"]);
  await pressMouse(found('button[type="submit"]'));
  assert.deepEqual(events.filter(event => event.startsWith("submit")), []);
  assert.deepEqual(events.filter(event => event.startsWith("change")), ["change ", "change 20-10-05"]);
  assert.equal(found('[role="spinbutton"][data-type="year"]').textContent, "20");
});

it.each(["Escape", "a press on empty page"])("finishes nothing on %s while the calendar is open", async way => {
  const events = await openedAfterTyping("year", ["2", "0"]);
  if (way === "Escape") {
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await settleFocus();
  } else {
    await pressMouse(found("form > p"));
  }
  assert.ok(document.querySelector('[role="grid"]') === null, "the calendar stayed open");
  assert.deepEqual(events, ["change "]);
});

it("keeps short range years private until all four digits are typed", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const onChange = vi.fn();
  onTestFinished(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
  });
  await act(async () => root.render(createElement(DateRangeInput, {
    label: "Dates", value: { from: "2025-10-05", to: "2026-10-20" }, onChange,
  })));
  await typeDateKeys(found('[role="spinbutton"][data-type="year"]'), ["2", "0", "2", "4"], false);
  assert.deepEqual(onChange.mock.calls, [[{ from: "2024-10-05", to: "2026-10-20" }]]);
});
