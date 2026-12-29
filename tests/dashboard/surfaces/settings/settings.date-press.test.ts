// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it } from "vitest";
import { typeDateKeys } from "../../../support/helpers/dashboard/date-keys.js";
import { pressMouse, settleFocus } from "../../../support/helpers/dashboard/mouse-press.js";
import { JOB_END_DATE, mountSettingsPage, savedJobEndDate, settingsClient } from "./settings.editor-harness.js";

it("keeps the focus on the job-end day pressed while its calendar is open", async () => {
  const transport = await settingsClient([]);
  const host = await mountSettingsPage(transport.client, "general");
  await act(async () => host.querySelector<HTMLElement>('button[aria-label="Choose job end date"]')?.click());
  await settleFocus();
  assert.ok(document.querySelector('[role="grid"]') !== null, "the calendar did not open");
  const day = host.querySelector<HTMLElement>('[data-settings-path$=".jobEndDate"] [role="spinbutton"][data-type="day"]');
  assert.ok(day, "the job-end date has no day");
  await pressMouse(day);
  assert.ok(document.querySelector('[role="grid"]') === null, "the calendar stayed open");
  assert.ok(document.activeElement === day, "the pressed day lost its focus");
});

it("closes Settings in one press and drops a short job-end year typed before its calendar opened", async () => {
  const applied: unknown[] = [];
  let closed = 0;
  const transport = await settingsClient(applied);
  const host = await mountSettingsPage(transport.client, "general", { onClose: () => { closed += 1; } });
  const part = (type: string) => host.querySelector<HTMLElement>(`[data-settings-path$=".jobEndDate"] [role="spinbutton"][data-type="${type}"]`) ?? assert.fail(`the job-end date has no ${type}`);
  await typeDateKeys(part("month"), ["1", "0"], false);
  await typeDateKeys(part("day"), ["0", "5"], false);
  await typeDateKeys(part("year"), ["2", "0"], false);
  await act(async () => host.querySelector<HTMLElement>('button[aria-label="Choose job end date"]')?.click());
  await settleFocus();
  const close = host.querySelector<HTMLElement>('button[aria-label="Back to app, Close settings"]');
  assert.ok(close, "Settings has no close button");
  await pressMouse(close);
  assert.equal(closed, 1);
  assert.doesNotMatch(document.body.textContent ?? "", /Discard changes\?/u);
  assert.equal(part("year").getAttribute("data-placeholder"), "true");
  assert.deepEqual(applied, []);
});

async function openJobEndCalendar(page: HTMLElement) {
  await act(async () => page.querySelector<HTMLElement>('button[aria-label="Choose job end date"]')?.click());
  await settleFocus();
  assert.ok(document.querySelector('[role="grid"]') !== null, "the calendar did not open");
}

it.each(["closed", "open"])("closes Settings in one press and sends nothing while the job-end day is empty with the calendar %s", async calendar => {
  let closed = 0;
  const { page, part, shown, sent } = await savedJobEndDate("06/19/2027", { onClose: () => { closed += 1; } });
  await typeDateKeys(part("day"), ["Backspace", "Backspace"], false);
  assert.equal(shown(), "06/dd/2027");
  if (calendar === "open") await openJobEndCalendar(page);
  await pressMouse(page.querySelector<HTMLElement>('button[aria-label="Back to app, Close settings"]') ?? assert.fail("Settings has no close button"));
  assert.deepEqual([sent(), closed, shown()], [[], 1, "06/19/2027"]);
  assert.doesNotMatch(document.body.textContent ?? "", /Discard changes\?/u);
});

it.each([{ typed: "06/20/2027" }])("sends the job-end date typed as $typed once with one press on Close", async ({ typed }) => {
  const { page, part, shown, sent } = await savedJobEndDate("06/19/2027");
  await typeDateKeys(part("day"), ["2", "0"], false);
  assert.equal(shown(), typed);
  await pressMouse(page.querySelector<HTMLElement>('button[aria-label="Back to app, Close settings"]') ?? assert.fail("Settings has no close button"));
  assert.deepEqual(sent(), [{ [JOB_END_DATE]: { set: typed } }]);
});

it.each([
  { typed: "02/30/2027", keys: [["day", ["3", "0"]], ["month", ["2"]]] },
  { typed: "06/31/2027", keys: [["day", ["3", "1"]]] },
] as const)("sends no job-end date typed as $typed with one press on Close", async ({ typed, keys }) => {
  const { page, part, shown, sent } = await savedJobEndDate("06/19/2027");
  for (const [type, typedKeys] of keys) await typeDateKeys(part(type), typedKeys, false);
  assert.equal(shown(), typed);
  await pressMouse(page.querySelector<HTMLElement>('button[aria-label="Back to app, Close settings"]') ?? assert.fail("Settings has no close button"));
  assert.deepEqual([sent(), shown()], [[], "06/19/2027"]);
});

it("fills the job-end day when the day just cleared is picked in the calendar", async () => {
  const { page, part, shown } = await savedJobEndDate("06/05/2027");
  await typeDateKeys(part("day"), ["Backspace"], false);
  assert.equal(shown(), "06/dd/2027");
  await openJobEndCalendar(page);
  await act(async () => document.querySelector<HTMLElement>('[role="button"][aria-label*="June 5, 2027"]')?.click());
  await settleFocus();
  assert.equal(shown(), "06/05/2027");
  await typeDateKeys(part("day"), []);
  assert.equal(shown(), "06/05/2027");
});
