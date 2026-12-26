// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, Fragment, useState } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, it, onTestFinished, vi } from "vitest";
import { ChoicePicker, DateInput, DateRangeInput } from "../../../../src/dashboard/ds/ui.js";
import { typeDateKeys, typeFocusedDate } from "../../../support/helpers/dashboard/date-keys.js";
import { pressMouse, settleFocus } from "../../../support/helpers/dashboard/mouse-press.js";

type Input = "two one-date inputs" | "the range input";

const INPUTS: readonly { input: Input }[] = [{ input: "two one-date inputs" }, { input: "the range input" }];
const SHORTCUTS = [{ value: "today", label: "Today" }, { value: "week", label: "Last 7 days" }];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView = () => undefined;
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
});

function found(selector: string, index = 0): HTMLElement {
  const element = document.querySelectorAll<HTMLElement>(selector)[index];
  assert.ok(element, `no ${selector} at ${String(index)}`);
  return element;
}

const calendars = () => document.querySelectorAll('[role="grid"]').length;
const dayPart = (index: number) => found('[role="spinbutton"][data-type="day"]', index);
const calendarButton = () => found('button[aria-label^="Choose start"]');

async function openStart(input: Input) {
  const finished: string[] = [];
  const pressed: string[] = [];
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  function Screen() {
    const [dates, setDates] = useState({ from: "2026-10-05", to: "2026-10-09" });
    const [shortcut, setShortcut] = useState("today");
    const fields = input === "the range input"
      ? createElement(DateRangeInput, { label: "Report dates", value: dates, onChange: setDates })
      : createElement(Fragment, null,
        createElement(DateInput, { label: "Start", value: dates.from, onChange: from => setDates(shown => ({ ...shown, from })), text: { onCommit: day => finished.push(day) } }),
        createElement(DateInput, { label: "End", value: dates.to, onChange: to => setDates(shown => ({ ...shown, to })) }));
    return createElement("main", { tabIndex: -1 },
      fields,
      createElement(ChoicePicker, { label: "Dates", value: shortcut, options: SHORTCUTS, onChange: setShortcut }),
      createElement("button", { type: "button", id: "refresh", onClick: () => pressed.push("refresh") }, "Refresh"),
      createElement("output", null, `${dates.from}..${dates.to}`),
      createElement("p", null, "Nothing to press"));
  }
  await act(async () => {
    root.render(createElement(Screen));
  });
  onTestFinished(async () => {
    await act(async () => {
      root.unmount();
    });
    document.body.replaceChildren();
  });
  const open = async () => {
    await act(async () => {
      calendarButton().click();
    });
    await settleFocus();
    assert.equal(calendars(), 1, "the Start calendar did not open");
  };
  return { finished, pressed, open, shown: () => found("output").textContent };
}

describe("a press outside an open calendar counts", () => {
  it.each(INPUTS)("types into the other date of $input after one press there", async ({ input }) => {
    const { open, shown } = await openStart(input);
    await open();
    await pressMouse(dayPart(1));
    assert.equal(calendars(), 0);
    assert.ok(document.activeElement === dayPart(1), "the pressed day lost its focus");
    await typeFocusedDate(["2", "0"]);
    assert.equal(shown(), "2026-10-05..2026-10-20");
  });

  it.each(INPUTS)("keeps the focus on a button pressed beside $input", async ({ input }) => {
    const { open, pressed } = await openStart(input);
    await open();
    await pressMouse(found("#refresh"));
    assert.equal(calendars(), 0);
    assert.deepEqual(pressed, ["refresh"]);
    assert.equal(document.activeElement?.id, "refresh");
  });

  it.each(INPUTS)("opens the dates menu beside $input with one press", async ({ input }) => {
    const { open } = await openStart(input);
    await open();
    await pressMouse(found('button[aria-label$=" Dates"]'));
    assert.equal(calendars(), 0);
    assert.ok(found('[role="menu"]').contains(document.activeElement), "the dates menu lost its focus");
  });

  it("finishes a typed date once when the press leaves the field from its own calendar", async () => {
    const { finished, open } = await openStart("two one-date inputs");
    await typeDateKeys(dayPart(0), ["2", "0"], false);
    await open();
    assert.deepEqual(finished, []);
    await pressMouse(found("#refresh"));
    assert.deepEqual(finished, ["2026-10-20"]);
  });

  it.each([{ press: "right", button: 2 }, { press: "middle", button: 1 }])("finishes a typed date once after a $press press on another control", async ({ button }) => {
    const { finished, open, pressed } = await openStart("two one-date inputs");
    await typeDateKeys(dayPart(0), ["2", "0"], false);
    await open();
    await pressMouse(found("#refresh"), button);
    assert.equal(calendars(), 0);
    assert.deepEqual(pressed, []);
    assert.equal(document.activeElement?.id, "refresh");
    assert.deepEqual(finished, ["2026-10-20"]);
  });
});

describe("a calendar closed without choosing another control gives the focus back to its button", () => {
  it.each(INPUTS)("on Escape in $input", async ({ input }) => {
    const { open } = await openStart(input);
    await open();
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await settleFocus();
    assert.equal(calendars(), 0);
    assert.ok(document.activeElement === calendarButton());
  });

  it.each(INPUTS)("on a press on empty page beside $input", async ({ input }) => {
    const { open } = await openStart(input);
    await open();
    await pressMouse(found("main > p"));
    assert.equal(calendars(), 0);
    assert.ok(document.activeElement === calendarButton());
  });

  it.each([
    { input: "two one-date inputs", days: [14], chosen: "2026-10-14..2026-10-09" },
    { input: "the range input", days: [14, 16], chosen: "2026-10-14..2026-10-16" },
  ] as const)("on a picked day in $input", async ({ input, days, chosen }) => {
    const { open, shown } = await openStart(input);
    await open();
    for (const day of days) {
      await act(async () => {
        found(`[role="button"][aria-label*="October ${String(day)}, 2026"]`).click();
      });
    }
    await settleFocus();
    assert.equal(shown(), chosen);
    assert.equal(calendars(), 0);
    assert.ok(document.activeElement === calendarButton());
  });
});
