// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it, onTestFinished, vi } from "vitest";
import { typeFocusedDate } from "../../../../support/helpers/dashboard/date-keys.js";
import { pressMouse, settleFocus } from "../../../../support/helpers/dashboard/mouse-press.js";
import { chooseRecordDates, typeRecordDate } from "../../../../support/helpers/dashboard/records-dates.js";
import { alertText, datesStatus, recordDateValue, withServerDay } from "../../../../support/helpers/dashboard/records-server-day.js";

const FUTURE = "Choose dates through today (Pacific)";

async function openStartCalendarAndEscape(host: HTMLElement) {
  await act(async () => host.querySelector<HTMLElement>('[role="group"][aria-label="Custom dates"] button')?.click());
  assert.ok(document.querySelector('[role="grid"]') !== null, "the Start calendar did not open");
  const seen = recordDateValue(host, "from");
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  return seen;
}

it.each([
  { title: "reads once when a typed Start day is finished", part: 1, keys: ["1", "8"], read: ["2026-12-18..2026-12-21"], line: undefined },
  { title: "reads once when a typed Start day is finished with Enter", part: 1, keys: ["1", "8", "Enter"], read: ["2026-12-18..2026-12-21"], line: undefined },
  { title: "asks for a four-digit year without reading", part: 5, keys: ["2", "6"], read: [], line: "Enter a four-digit year" },
  { title: "asks for both dates without reading when one is cleared", part: 1, keys: ["Backspace", "Backspace"], read: [], line: "Choose both dates" },
  { title: "says End is after today without reading", part: 4, keys: ["2", "2"], read: [], line: "End is after today" },
  { title: "says Start is after today without reading", part: 1, keys: ["2", "2"], read: [], line: "Start is after today" },
])("$title", ({ part, keys, read, line }) =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    await typeRecordDate(host, part, keys, keys.at(-1) !== "Enter");
    assert.deepEqual(reads().slice(2), read);
    assert.equal(datesStatus(host), line);
  }));

it("hides the rows from the first typed date part until the dates are read or match the loaded days again", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    const rows = () => host.querySelectorAll("tbody button[aria-expanded]").length;
    const loading = () => host.querySelector('[aria-label="Loading records"]') !== null;
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    assert.deepEqual([rows(), loading()], [100, false]);
    await typeRecordDate(host, 1, ["1", "8"], false);
    assert.deepEqual([rows(), loading()], [0, true]);
    assert.deepEqual(reads().slice(2), []);
    await typeRecordDate(host, 1, []);
    assert.deepEqual(reads().slice(2), ["2026-12-18..2026-12-21"]);
    assert.deepEqual([rows(), loading()], [100, false]);
    await typeRecordDate(host, 4, ["2", "2"]);
    assert.equal(datesStatus(host), "End is after today");
    assert.deepEqual([rows(), loading()], [0, false]);
    await typeRecordDate(host, 4, ["2", "1"]);
    assert.deepEqual([rows(), loading()], [100, false]);
    assert.deepEqual(reads().slice(3), []);
  }));

it.each([
  { way: "after Enter", keys: ["1", "8", "Enter"] },
  { way: "before the date is finished", keys: ["1", "8"] },
])("keeps a typed Start day and reads it once when the field's own calendar opens $way", ({ keys }) =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    await typeRecordDate(host, 1, keys, false);
    assert.equal(await openStartCalendarAndEscape(host), "2026-12-18");
    await typeRecordDate(host, 1, []);
    assert.deepEqual(reads().slice(2), ["2026-12-18..2026-12-21"]);
    assert.equal(recordDateValue(host, "from"), "2026-12-18");
    assert.equal(datesStatus(host), undefined);
  }));

it.each([
  { way: "leaving the field", keys: ["3", "1"] },
  { way: "Enter", keys: ["3", "1", "Enter"] },
])("asks for both dates without reading when End is typed as November 31 and finished by $way", ({ keys }) =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Last 30 days");
    await chooseRecordDates(host, "Custom date");
    await typeRecordDate(host, 3, ["1", "1"], false);
    await typeRecordDate(host, 4, keys, keys.at(-1) !== "Enter");
    assert.deepEqual(reads().slice(2), []);
    assert.equal(recordDateValue(host, "to"), "");
    assert.equal(datesStatus(host), "Choose both dates");
  }));

it("keeps a half-cleared date while the window is not focused and asks for it after the field is left", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    onTestFinished(() => focused.mockRestore());
    await typeRecordDate(host, 1, ["Backspace", "Backspace"]);
    assert.equal(datesStatus(host), undefined);
    assert.deepEqual([...host.querySelectorAll('[role="spinbutton"]')].slice(0, 3).map(part => part.getAttribute("data-placeholder") === "true"), [false, true, false]);
    focused.mockReturnValue(true);
    await typeRecordDate(host, 1, []);
    assert.equal(datesStatus(host), "Choose both dates");
    assert.deepEqual(reads().slice(2), []);
  }));

it("empties Start and asks for both dates when its year is typed as 0", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    await typeRecordDate(host, 2, ["0"]);
    assert.deepEqual([...host.querySelectorAll('[role="spinbutton"]')].slice(0, 3).map(part => part.getAttribute("data-placeholder") === "true"), [true, true, true]);
    assert.equal(recordDateValue(host, "from"), "");
    assert.equal(datesStatus(host), "Choose both dates");
    assert.deepEqual(reads().slice(2), []);
  }));

it("holds typed input for the server's new day until Today reaches it while the clock is stopped", () =>
  withServerDay("2026-12-20", "2026-12-20", async ({ host, reads, server, press }) => {
    server("2026-12-21");
    await chooseRecordDates(host, "Custom date");
    await typeRecordDate(host, 4, ["2", "1"]);
    assert.deepEqual(reads(), ["2026-12-20..2026-12-20"]);
    assert.equal(datesStatus(host), "End is after today");
    assert.equal(recordDateValue(host, "to"), "2026-12-21");
    await press();
    assert.deepEqual(reads().slice(1), ["2026-12-20..2026-12-20", "2026-12-21..2026-12-21"]);
    assert.ok(alertText(host) === undefined);
  }));

it("shows the server's new day when its answer to Today arrives after Custom date was opened", () =>
  withServerDay("2026-12-20", "2026-12-20", async ({ host, reads, server, press, hold }) => {
    server("2026-12-21");
    const answer = hold();
    await press();
    await chooseRecordDates(host, "Custom date");
    assert.equal(recordDateValue(host, "from"), "2026-12-20");
    await answer();
    assert.deepEqual(reads().slice(1), ["2026-12-20..2026-12-20", "2026-12-21..2026-12-21"]);
    assert.ok(host.querySelector('button[aria-label="Today Dates"]'), "the dates menu does not show Today");
    assert.equal(recordDateValue(host, "from"), undefined);
  }));

it("leaves a typed future date alone, then reaches the server's day in one press", () =>
  withServerDay("2026-12-22", "2026-12-21", async ({ host, reads, press }) => {
    await chooseRecordDates(host, "Custom date");
    await typeRecordDate(host, 4, ["2", "3"]);
    assert.deepEqual(reads().slice(2), []);
    assert.equal(datesStatus(host), "End is after today");
    assert.equal(recordDateValue(host, "to"), "2026-12-23");
    assert.ok(alertText(host) === undefined);
    await press();
    assert.deepEqual(reads().slice(2), ["2026-12-21..2026-12-21"]);
    assert.ok(alertText(host) === undefined);
  }));

it("beside the alert of a refused range, says why other dates cannot be read and nothing when the line would repeat the alert", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads, server }) => {
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    server("2026-12-19");
    await typeRecordDate(host, 1, ["1", "8"]);
    assert.deepEqual(reads().slice(2), ["2026-12-18..2026-12-21"]);
    assert.equal(alertText(host), FUTURE);
    assert.ok(host.querySelector('[role="alert"] button') === null);
    assert.equal(datesStatus(host), undefined);
    await typeRecordDate(host, 0, ["1", "0"]);
    assert.equal(datesStatus(host), "Select up to 31 consecutive days in order");
    await typeRecordDate(host, 4, ["2", "2"]);
    assert.equal(datesStatus(host), undefined);
    assert.equal(alertText(host), FUTURE);
    assert.deepEqual(reads().slice(3), []);
  }));

it("says End is after today beside a failed load, without reading", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads, server }) => {
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    server("2026-12-21", true);
    await typeRecordDate(host, 1, ["1", "8"]);
    assert.deepEqual(reads().slice(2), ["2026-12-18..2026-12-21"]);
    assert.match(alertText(host) ?? "", /^Could not load records/u);
    await typeRecordDate(host, 4, ["2", "5", "Enter"], false);
    assert.equal(datesStatus(host), "End is after today");
    assert.deepEqual(reads().slice(3), []);
  }));

it("names no shown dates when reading the same day again failed", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads, server, press }) => {
    server("2026-12-21", true);
    await press();
    assert.match(alertText(host) ?? "", /^Could not load records/u);
    await chooseRecordDates(host, "Custom date");
    await typeRecordDate(host, 4, ["2", "2", "Enter"], false);
    assert.equal(datesStatus(host), "End is after today");
    assert.deepEqual(reads().slice(2), []);
  }));

it("keeps the line of unread typed dates over midnight and reads them when the date is finished again", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads, server, midnight }) => {
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    await typeRecordDate(host, 4, ["2", "2"]);
    assert.equal(datesStatus(host), "End is after today");
    server("2026-12-22");
    await midnight("2026-12-22");
    assert.equal(datesStatus(host), "End is after today");
    assert.deepEqual(reads().slice(2), []);
    await typeRecordDate(host, 4, []);
    assert.deepEqual(reads().slice(2), ["2026-12-15..2026-12-22"]);
    assert.equal(datesStatus(host), undefined);
  }));

it("reads an End day typed after one press there while the Start calendar is open", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    await act(async () => host.querySelector<HTMLElement>('[role="group"][aria-label="Custom dates"] button')?.click());
    await settleFocus();
    const day = host.querySelectorAll<HTMLElement>('[role="group"][aria-label="Custom dates"] [data-type="day"]')[1];
    assert.ok(day, "the End day is missing");
    await pressMouse(day);
    assert.ok(document.querySelector('[role="grid"]') === null, "the Start calendar stayed open");
    await typeFocusedDate(["2", "0", "Enter"]);
    assert.deepEqual(reads().slice(2), ["2026-12-15..2026-12-20"]);
  }));

it("uses the refusal day when opening two days ahead without a previous read", () =>
  withServerDay("2026-12-23", "2026-12-21", async ({ host, reads, press }) => {
    assert.deepEqual(reads(), ["2026-12-23..2026-12-23", "2026-12-21..2026-12-21"]);
    await press();
    assert.deepEqual(reads().slice(2), ["2026-12-21..2026-12-21"]);
    assert.equal(alertText(host), undefined);
  }));

it("returns to the clock day at midnight and follows the server rollover during Today", () =>
  withServerDay("2026-12-22", "2026-12-21", async ({ host, reads, midnight, server, hold, press }) => {
    await midnight("2026-12-23");
    const answer = hold();
    await press();
    assert.deepEqual(reads().slice(2), ["2026-12-23..2026-12-23"]);
    server("2026-12-22");
    await answer();
    assert.deepEqual(reads().slice(2), ["2026-12-23..2026-12-23", "2026-12-22..2026-12-22"]);
    assert.ok(host.querySelector('button[aria-label="Today Dates"]'));
    assert.equal(alertText(host), undefined);
  }));

it.each([
  { arrow: "Previous month", button: 0, before: [], day: "October 21", after: "October 22" },
  { arrow: "Next month", button: 1, before: ["Previous month"], day: "November 21", after: "November 22" },
])("moves the focus to the days when the mouse presses $arrow in a Records calendar", ({ arrow, button, before, day, after }) =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Custom date");
    const trigger = host.querySelectorAll<HTMLElement>('[role="group"][aria-label="Custom dates"] button')[button];
    assert.ok(trigger, "the calendar button is missing");
    await pressMouse(trigger);
    const previous = document.querySelector<HTMLElement>('button[aria-label="Previous month"]');
    assert.ok(previous, "the calendar has no Previous month");
    await act(async () => previous.focus());
    await act(async () => previous.click());
    await settleFocus();
    assert.ok(document.querySelector('[role="grid"] [tabindex="0"][aria-label*="November 21, 2026"]'), "the calendar did not turn to November");
    assert.ok(document.activeElement === previous, "a keyboard press moved the focus off the arrow");
    for (const label of [...before, arrow]) {
      const pressed = document.querySelector<HTMLElement>(`button[aria-label="${label}"]`);
      assert.ok(pressed, `the calendar has no ${label}`);
      await pressMouse(pressed);
    }
    assert.ok(document.activeElement?.matches(`[role="grid"] [tabindex="0"][aria-label*="${day}, 2026"]`), `the focus is not on ${day}`);
    await typeFocusedDate(["ArrowRight"]);
    assert.ok(document.activeElement?.matches(`[role="grid"] [aria-label*="${after}, 2026"]`), `the arrow key did not reach ${after}`);
    await typeFocusedDate(["Escape"]);
    await settleFocus();
    assert.ok(document.querySelector('[role="grid"]') === null, "Escape left the calendar open");
    assert.ok(document.activeElement === trigger, "Escape did not return to the calendar button");
    assert.deepEqual(reads(), ["2026-12-21..2026-12-21"]);
  }));

it("closes Export on an unfinished date and blocks a single workflow after a failed read", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, server, press }) => {
    const trigger = () => [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Export");
    await act(async () => host.querySelector<HTMLElement>('button[aria-label$=" Workflow"]')?.click());
    await act(async () => document.querySelector<HTMLElement>('[role="menuitemcheckbox"][aria-label="Person Lookup"]')?.click());
    await act(async () => host.querySelector<HTMLElement>('button[aria-label$=" Workflow"]')?.click());
    assert.ok(host.querySelector('button[aria-label="Person Lookup Workflow"]'));
    await chooseRecordDates(host, "Custom date");
    await act(async () => trigger()?.click());
    assert.ok(document.querySelector('[role="menu"][aria-label="Export records"]'));
    await typeRecordDate(host, 1, ["Backspace"], false);
    assert.equal(trigger()?.disabled, true);
    assert.ok(document.querySelector('[aria-label="Export records"]') === null);
    await press();
    assert.equal(trigger()?.disabled, false);
    server("2026-12-21", true);
    await press();
    assert.match(alertText(host) ?? "", /^Could not load records/u);
    await chooseRecordDates(host, "Custom date");
    await typeRecordDate(host, 4, ["2", "2", "Enter"], false);
    assert.equal(datesStatus(host), "End is after today");
    assert.equal(trigger()?.disabled, true);
  }));
