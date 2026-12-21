import { z } from "zod";
import type { ElementHandle, Frame } from "playwright";
import { EidSchema } from "../../../../rules/identity/ids.js";
import { PayRuleReadSchema } from "../../../../models/ui/new-kronos-pay-rule.js";
import { CONTROL_TIMEOUT_MS, NewKronosDriverError, type KronosVisit } from "./driver-controls.js";
import { peopleSelectors, payRuleUi as ui } from "./pay-rule-ui-registry.js";

const employeeIdPattern = /(?<!\d)\d{8}(?!\d)/gu;

export function displayedEmployeeId(title: string | null, text: string) {
  const ids = new Set(`${title ?? ""} ${text}`.match(employeeIdPattern));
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

function observePeopleGrid(table: Element, watch: boolean) {
  function snapshot() {
    const texts = (scope: Element, selector: string) => Array.from(scope.querySelectorAll(selector), cell => cell.textContent?.trim() ?? "");
    return { count: table.getAttribute("aria-rowcount"), headings: texts(table, "[role='columnheader']"),
      rows: Array.from(table.querySelectorAll("[id^='row'][id$='payRuleGrid']"), row => ({
        id: row.id, cells: texts(row, "[role='gridcell']"),
      })) };
  }
  const grid = snapshot();
  if (!watch) return { grid };
  const approved = JSON.stringify(grid);
  return { grid, table, unchanged: () => JSON.stringify(snapshot()) === approved };
}

type PeopleSave = { button: Element; emplId: string; selectors: typeof peopleSelectors; idPattern: RegExp };

function guardPeopleSave(state: ReturnType<typeof observePeopleGrid>, save: PeopleSave) {
  const { button, emplId, selectors, idPattern } = save;
  const doc = button.ownerDocument;
  if (!doc.defaultView || !state.table || state.table.ownerDocument !== doc || !state.unchanged) throw new Error("Save has no People grid observation in its document");
  const table = state.table, unchanged = state.unchanged;
  const controller = new AbortController();
  let phase: "pending" | "armed" | "pressed" | "spent" = "pending";
  function possibleHeader(person: Element) {
    return getComputedStyle(person).display === "contents" || person.checkVisibility({ visibilityProperty: true });
  }
  function provesPerson() {
    const [person, duplicate] = Array.from(doc.querySelectorAll(selectors.person)).filter(possibleHeader);
    if (!person || duplicate) return false;
    const { width, height } = person.getBoundingClientRect();
    const ids = new Set(`${person.getAttribute("title") ?? ""} ${person.textContent ?? ""}`.match(idPattern));
    return width > 0 && height > 0 && ids.size === 1 && ids.has(emplId);
  }
  function unique(selector: string, element: Element) {
    const matches = doc.querySelectorAll(selector);
    return matches.length === 1 && matches[0] === element;
  }
  const provesSaveButton = () => unique(selectors.save, button) && !button.matches(":disabled") && !button.closest('[aria-disabled="true"]');
  function checkGesture(event: Event) {
    let allow = false;
    try {
      const expectedPhase = event.type === "pointerdown" ? "armed" : "pressed";
      allow = phase === expectedPhase && event.isTrusted && event instanceof MouseEvent
        && button.isConnected && event.composedPath().includes(button)
        && button.contains(doc.elementFromPoint(event.clientX, event.clientY))
        && provesSaveButton() && unique(selectors.grid, table) && provesPerson() && unchanged();
    } finally {
      phase = allow && event.type !== "click" ? "pressed" : "spent";
      if (!allow) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
  }
  for (const event of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    doc.defaultView.addEventListener(event, checkGesture, { capture: true, signal: controller.signal });
  }
  return {
    grid: state.grid,
    arm() {
      if (phase !== "pending") throw new Error("People Save gesture was already refused");
      phase = "armed";
    },
    stop() { controller.abort(); },
  };
}

export async function readPeopleGrid(visit: KronosVisit, root: Frame) {
  visit.assertCurrent();
  const { grid } = await ui.grid(root).evaluate(observePeopleGrid, false, { timeout: CONTROL_TIMEOUT_MS });
  visit.assertCurrent();
  return readGridRows(grid);
}

export async function observePeopleSave(root: Frame, button: ElementHandle<HTMLElement | SVGElement>, emplId: string) {
  const observation = await ui.grid(root).evaluateHandle(observePeopleGrid, true, { timeout: CONTROL_TIMEOUT_MS });
  try {
    return await observation.evaluateHandle(guardPeopleSave, { button, emplId, selectors: peopleSelectors, idPattern: employeeIdPattern });
  } finally {
    await observation.dispose();
  }
}
