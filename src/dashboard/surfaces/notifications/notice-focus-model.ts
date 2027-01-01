import type { KeyboardEvent } from "react";
import { noticeSections } from "./notice-rows-model.js";
import type { NotificationItem } from "./notifications-view-model.js";

const NOTICE_BUTTON = "button.notice-main:not(:disabled)";
const ARROW_STEPS: Readonly<Partial<Record<string, number>>> = { ArrowDown: 1, ArrowUp: -1 };

export type FocusMove = { cleared: readonly string[]; after?: readonly (string | undefined)[] };

const noticeEntries = (scroll: HTMLElement | null) => [...(scroll?.querySelectorAll<HTMLElement>("li[data-key]") ?? [])];

export function entriesAround(scroll: HTMLElement | null, key: string): readonly (string | undefined)[] {
  const entries = noticeEntries(scroll), entry = entries.find(candidate => candidate.dataset.key === key);
  const row = entry?.parentElement?.closest<HTMLElement>("li[data-key]");
  const peers = entries.filter(candidate => candidate.parentElement?.closest("li[data-key]") === row);
  const index = entry === undefined ? -1 : peers.indexOf(entry);
  return [...peers.slice(index + 1), ...peers.slice(0, Math.max(index, 0)).reverse(), ...(row ? [row] : [])].map(candidate => candidate.dataset.key);
}

export function entryAfterClear(move: FocusMove, scroll: HTMLElement | null): HTMLElement | null | undefined {
  const entries = noticeEntries(scroll).filter(entry => entry.querySelector(NOTICE_BUTTON) !== null);
  const next = move.after === undefined ? entries[0] : move.after.map(key => entries.find(entry => entry.dataset.key === key)).find(entry => entry !== undefined);
  return next?.querySelector<HTMLElement>("button.notice-main");
}

export function noticeIdOf(target: HTMLElement): string | undefined {
  const person = target.closest<HTMLElement>("li.notice-person");
  return person === null ? target.closest<HTMLElement>("li.notice-row")?.dataset.id : person.dataset.key;
}

export function entryOfNotice(scroll: HTMLElement | null, id: string | undefined, items: readonly NotificationItem[]): HTMLElement | null | undefined {
  const row = noticeSections(items).flatMap(section => section.rows).find(candidate => candidate.items.some(item => item.id === id));
  const entries = noticeEntries(scroll), person = entries.find(entry => entry.classList.contains("notice-person") && entry.dataset.key === id);
  return (person ?? entries.find(entry => entry.dataset.key === row?.key))?.querySelector<HTMLElement>(NOTICE_BUTTON);
}

export function moveBetweenNotices(event: KeyboardEvent<HTMLElement>): void {
  const button = event.target instanceof Element ? event.target.closest<HTMLElement>(NOTICE_BUTTON) : null;
  if (button === null) return;
  const step = ARROW_STEPS[event.key];
  if (step !== undefined) {
    event.preventDefault();
    const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>(NOTICE_BUTTON)];
    buttons[buttons.indexOf(button) + step]?.focus();
    return;
  }
  const row = button.closest("li.notice-row")?.querySelector<HTMLElement>("button.notice-main"), expanded = row?.getAttribute("aria-expanded");
  if (event.key === "ArrowRight" && button === row && expanded === "false") row.click();
  if (event.key !== "ArrowLeft" || expanded !== "true") return;
  if (button === row) row.click();
  else row?.focus();
}
