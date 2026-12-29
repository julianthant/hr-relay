import assert from "node:assert/strict";
import { act } from "react";

type RecordFilter = "Workflow" | "Result";

const filterTrigger = (host: HTMLElement, filter: RecordFilter) => {
  const trigger = host.querySelector<HTMLElement>(`button[aria-label$=" ${filter}"]`);
  assert.ok(trigger, `the ${filter} filter is missing`);
  return trigger;
};

export const filterLabel = (host: HTMLElement, filter: RecordFilter) => filterTrigger(host, filter).getAttribute("aria-label");

export const filterChoices = (filter: RecordFilter) =>
  [...document.querySelectorAll<HTMLElement>(`[role="menu"][aria-label="${filter}"] [role="menuitemcheckbox"]`)];

export const checkedChoices = (filter: RecordFilter) =>
  filterChoices(filter).filter(choice => choice.getAttribute("aria-checked") === "true").map(choice => choice.textContent);

export async function toggleRecordFilter(host: HTMLElement, filter: RecordFilter, label: string) {
  const trigger = filterTrigger(host, filter);
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => trigger.click());
  const choice = filterChoices(filter).find(item => item.textContent === label);
  assert.ok(choice, `the ${filter} filter has no ${label}`);
  await act(async () => choice.click());
}

export async function chooseRecordFilter(host: HTMLElement, filter: RecordFilter, label: string) {
  await toggleRecordFilter(host, filter, label);
  await act(async () => filterTrigger(host, filter).click());
}
