// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it } from "vitest";
import { typeDateKeys } from "../../../support/helpers/dashboard/date-keys.js";
import { pressMouse, settleFocus } from "../../../support/helpers/dashboard/mouse-press.js";
import { mountSettingsPage, settingsClient } from "./settings.editor-harness.js";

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

it("asks before closing Settings on a short job-end year typed before its calendar opened", async () => {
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
  const close = host.querySelector<HTMLElement>('button[aria-label="Close settings"]');
  assert.ok(close, "Settings has no close button");
  await pressMouse(close);
  assert.equal(closed, 0);
  assert.match(document.body.textContent ?? "", /Discard changes\?/u);
  assert.match(host.textContent ?? "", /Enter a date as M\/D\/YYYY or MM\/DD\/YYYY\./u);
  assert.equal(part("year").textContent, "20");
  assert.deepEqual(applied, []);
});
