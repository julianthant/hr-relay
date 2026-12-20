import { z } from "zod";
import type { Frame } from "playwright";
import { EidSchema } from "../../../../rules/identity/ids.js";
import { PayRuleReadSchema } from "../../../../models/ui/new-kronos-pay-rule.js";
import { CONTROL_TIMEOUT_MS, NewKronosDriverError, type KronosVisit } from "./driver-controls.js";
import { payRuleUi as ui } from "./pay-rule-ui-registry.js";

export function displayedEmployeeId(title: string | null, text: string) {
  const ids = new Set(`${title ?? ""} ${text}`.match(/(?<!\d)\d{8}(?!\d)/gu));
  if (ids.size !== 1) throw new NewKronosDriverError("People must display exactly one employee ID");
  return EidSchema.parse([...ids][0]);
}

export async function peopleEmployee(visit: KronosVisit, root: Frame) {
  visit.assertCurrent();
  const header = await ui.person(root).evaluate(element => ({ title: element.getAttribute("title"), text: element.textContent ?? "" }),
    undefined, { timeout: CONTROL_TIMEOUT_MS });
  visit.assertCurrent();
  return displayedEmployeeId(header.title, header.text);
}

const gridSchema = z.strictObject({
  count: z.string().regex(/^[1-9]\d*$/u),
  headings: z.tuple([z.string(), z.string(), z.literal("Pay Rule"), z.literal("Effective Date")]),
  rows: z.array(z.strictObject({ id: z.string(), cells: z.tuple([z.string(), z.string(), z.string(), z.string()]) })).min(1),
});

export function gridDate(value: string) {
  const parts = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
  if (!parts?.[1] || !parts[2] || !parts[3]) throw new NewKronosDriverError("Effective date is missing or invalid");
  return z.iso.date().parse(`${parts[3]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`);
}

export function readGridRows(value: unknown) {
  const { rows, count } = gridSchema.parse(value);
  if (Number(count) !== rows.length) throw new NewKronosDriverError("Incomplete People pay rule grid");
  const result = rows.flatMap(({ id, cells }, index) => {
    if (id !== `row${String(index)}payRuleGrid`) throw new NewKronosDriverError("Unproved pay rule row order");
    const code = cells[2].trim(), date = cells[3].trim();
    if (!code && !date && index === rows.length - 1) return [];
    if (!code) throw new NewKronosDriverError("Missing pay rule code");
    return [{ code, effectiveDate: gridDate(date) }];
  });
  return PayRuleReadSchema.shape.rows.parse(result);
}

export function observePeopleGrid(table: Element, button?: Element) {
  function snapshot() {
    const texts = (scope: Element, selector: string) => Array.from(scope.querySelectorAll(selector), cell => cell.textContent?.trim() ?? "");
    return { count: table.getAttribute("aria-rowcount"), headings: texts(table, "[role='columnheader']"),
      rows: Array.from(table.querySelectorAll("[id^='row'][id$='payRuleGrid']"), row => ({
        id: row.id, cells: texts(row, "[role='gridcell']"),
      })) };
  }
  const grid = snapshot();
  if (!button) return { grid };
  const approved = JSON.stringify(grid);
  const controller = new AbortController();
  const guard = { armed: false, stop() { controller.abort(); } };
  window.addEventListener("click", event => {
    if (!event.composedPath().includes(button)) return;
    let allow = false;
    try {
      allow = guard.armed && event.isTrusted && table.isConnected
        && document.querySelectorAll("#payRuleGrid").length === 1 && table.id === "payRuleGrid" && JSON.stringify(snapshot()) === approved;
    } finally {
      guard.armed = false;
      if (!allow) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
  }, { capture: true, signal: controller.signal });
  return { grid, guard };
}

export async function readPeopleGrid(visit: KronosVisit, root: Frame) {
  visit.assertCurrent();
  const { grid } = await ui.grid(root).evaluate(observePeopleGrid, undefined, { timeout: CONTROL_TIMEOUT_MS });
  visit.assertCurrent();
  return readGridRows(grid);
}
