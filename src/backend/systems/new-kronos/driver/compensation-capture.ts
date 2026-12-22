import type { KronosVisit } from "./driver-controls.js";
import { tick, POLL_INTERVAL_MS, NewKronosDriverError } from "./driver-controls.js";
import { parseTimecardDate } from "../../../../rules/kronos/timecard-range.js";


async function workedDateVisible(visit: KronosVisit, month: number, day: number) {
  return visit.page.evaluate(({ month, day }) => {
    const viewport = document.querySelector(".ui-grid-viewport");
    if (!(viewport instanceof HTMLElement)) return false;
    const visible = viewport.getBoundingClientRect();
    return [...viewport.querySelectorAll('[role="row"]')].some(row => {
      if (row.textContent === null) throw new Error("Compensation worked-date row is unreadable");
      const match = /(?:^|\s)(\d{1,2})\/(\d{1,2})(?:\s|$)/u.exec(row.textContent.replace(/\s+/gu, " ").trim());
      const rect = row.getBoundingClientRect();
      return match !== null && Number(match[1]) === month && Number(match[2]) === day && rect.top >= visible.top && rect.bottom <= visible.bottom;
    });
  }, { month, day });
}

export async function revealCompensationWorkedDate(visit: KronosVisit, date: string) {
  const target = parseTimecardDate(date, "compensation worked date");
  const month = target.getMonth() + 1, day = target.getDate();
  let top = 0;
  for (let step = 0; step < 200; step++) {
    visit.assertCurrent();
    const read = await visit.page.evaluate(({ top, month, day }) => {
      const viewports = [...document.querySelectorAll(".ui-grid-viewport")];
      const dateViewport = viewports[0], dataViewport = viewports.at(-1);
      if (!(dateViewport instanceof HTMLElement) || !(dataViewport instanceof HTMLElement) || viewports.length < 2) throw new Error("Compensation timecard viewports are unavailable");
      const rows = [...dateViewport.querySelectorAll('[role="row"]')];
      const matches = rows.filter(row => {
        if (row.textContent === null) throw new Error("Compensation worked-date row is unreadable");
        const match = /(?:^|\s)(\d{1,2})\/(\d{1,2})(?:\s|$)/u.exec(row.textContent.replace(/\s+/gu, " ").trim());
        return match !== null && Number(match[1]) === month && Number(match[2]) === day;
      });
      if (matches.length > 1) throw new Error("Compensation worked-date row is ambiguous");
      const row = matches[0];
      const position = row === undefined ? top : dateViewport.scrollTop + row.getBoundingClientRect().top
        - dateViewport.getBoundingClientRect().top - Math.max(0, (dateViewport.clientHeight - row.getBoundingClientRect().height) / 2);
      for (const viewport of viewports) {
        if (!(viewport instanceof HTMLElement)) throw new Error("Compensation timecard viewport is unreadable");
        viewport.scrollTop = Math.max(0, position);
        viewport.dispatchEvent(new Event("scroll", { bubbles: true }));
      }
      return { found: row !== undefined, scrollTop: dataViewport.scrollTop, end: dataViewport.scrollHeight - dataViewport.clientHeight, height: dataViewport.clientHeight };
    }, { top, month, day });
    visit.assertCurrent();
    await tick(POLL_INTERVAL_MS);
    if (read.found && await workedDateVisible(visit, month, day)) {
      visit.assertCurrent();
      return;
    }
    if (read.found) {
      top = read.scrollTop;
      continue;
    }
    if (read.height <= 0 || read.scrollTop >= read.end) throw new NewKronosDriverError("The verified compensation worked date could not be shown for capture");
    top = Math.min(read.end, read.scrollTop + Math.max(1, read.height * 0.6));
  }
  throw new NewKronosDriverError("Compensation worked-date capture exceeded the scroll ceiling");
}
