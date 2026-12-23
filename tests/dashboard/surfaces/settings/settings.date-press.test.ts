// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it } from "vitest";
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
