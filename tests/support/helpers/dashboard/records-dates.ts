import assert from "node:assert/strict";
import { act } from "react";

const FIELDS = '[role="group"][aria-label="Custom dates"]';

export async function chooseRecordDates(host: HTMLElement, label: string) {
  const trigger = host.querySelector<HTMLElement>('button[aria-label$=" Dates"]');
  assert.ok(trigger, "the dates dropdown is missing");
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => trigger.click());
  const row = document.querySelector<HTMLElement>(`[role="menuitemradio"][aria-label="${label}"]`);
  assert.ok(row, `the dates dropdown has no ${label}`);
  await act(async () => row.click());
}

export async function chooseRecordFieldDay(host: HTMLElement, field: "from" | "to", day: string) {
  const calendar = host.querySelectorAll<HTMLElement>(`${FIELDS} button`)[field === "from" ? 0 : 1];
  assert.ok(calendar, `the ${field} calendar button is missing`);
  await act(async () => calendar.click());
  const cell = document.querySelector<HTMLElement>(`[role="button"][aria-label*="${day}, 2026"]`);
  assert.ok(cell, `the calendar has no ${day}`);
  await act(async () => cell.click());
}

export async function typeRecordDate(host: HTMLElement, part: number, keys: readonly string[]) {
  const target = host.querySelectorAll<HTMLElement>(`${FIELDS} [role="spinbutton"]`)[part];
  assert.ok(target, `date part ${part} is missing`);
  await act(async () => target.focus());
  for (const key of keys) {
    const event = key === "Backspace" ? new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
      : new InputEvent("beforeinput", { data: key, inputType: "insertText", bubbles: true, cancelable: true });
    await act(async () => {
      target.dispatchEvent(event);
    });
  }
  await act(async () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
}
